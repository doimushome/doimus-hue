let savedApi = null;
let log = null;
let pollTimer = null;
let pollInFlight = false;
const registeredDevices = new Map();
const toEntries = (x) => (Array.isArray(x) ? x : Object.entries(x));

function briToDoimus(v) { return Math.round((v / 254) * 100); }

function doimusToBri(v) { return Math.round((Math.min(100, Math.max(0, v || 100)) / 100) * 254); }

function ctToDoimus(v) { return Math.round(1000000 / Math.max(153, Math.min(500, v))); }

function doimusToCt(v) {
  return Math.max(153, Math.min(500, Math.round(1000000 / (v || 3700))));
}

function hueLightToState(light) {
  const s = light.state || {};
  const state = { on: s.on === true };
  if (s.bri !== undefined) state.brightness = briToDoimus(s.bri);
  if (s.ct !== undefined) state.color_temp = ctToDoimus(s.ct);
  if (s.hue !== undefined) state.hue = Math.round((s.hue / 65535) * 360);
  if (s.sat !== undefined) state.saturation = Math.round((s.sat / 254) * 100);
  return state;
}

function hueSensorToState(sensor) {
  const s = sensor.state || {};
  const config = sensor.config || {};
  const state = {};

  if (s.presence !== undefined) state.motion = s.presence === true;
  if (s.temperature !== undefined) state.temperature = Math.round((s.temperature / 100) * 10) / 10;
  if (s.lightlevel !== undefined) {
    state.illuminance = Math.round(10 ** ((s.lightlevel - 1) / 10000));
  }
  if (s.flag !== undefined) state.contact = s.flag === true;
  if (s.buttonevent !== undefined) state.button_event = s.buttonevent;
  if (config.battery !== undefined) state.battery = config.battery;

  const reachable = config.reachable !== false;
  state.online = reachable;

  return state;
}

function lightCaps(light) {
  const caps = ["on"];
  if (light.state && light.state.bri !== undefined) caps.push("brightness");
  if (light.state && light.state.ct !== undefined) caps.push("color_temp");
  if (light.state && light.state.hue !== undefined) { caps.push("hue", "saturation"); }
  return caps;
}

function sensorCaps(sensor) {
  const caps = [];
  const type = (sensor.type || "").toLowerCase();
  if (type.includes("presence") || type.includes("motion")) caps.push("motion");
  if (type.includes("temperature")) caps.push("temperature");
  if (type.includes("lightlevel") || type.includes("light_level")) caps.push("illuminance");
  if (type.includes("contact") || type.includes("openclose")) caps.push("contact");
  if (sensor.config && sensor.config.battery !== undefined) caps.push("battery");
  caps.push("online");
  return caps;
}

// The Hue cloud discovery service (discovery.meethue.com) lists every bridge
// that answered on the caller's public IP. It needs no credentials, so both
// start() and the setup form's "Scan" button reuse it.
async function discoverBridges() {
  try {
    const res = await fetch("https://discovery.meethue.com/", { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function bridgeLabel(bridge, index, total) {
  const id = bridge && bridge.id ? String(bridge.id) : "";
  if (id) return `Philips Hue Bridge ${id.slice(-6).toUpperCase()}`;
  return total > 1 ? `Philips Hue Bridge ${index + 1}` : "Philips Hue Bridge";
}

// Discovery action: offers the bridges as pickable candidates for the app.
async function discoverCandidates() {
  const bridges = await discoverBridges();
  return bridges
    .filter((b) => b && b.internalipaddress)
    .map((b, i) => ({ name: bridgeLabel(b, i, bridges.length), ip: b.internalipaddress }));
}

function makeClient(baseURL, apiKey) {
  return async (method, path, body) => {
    const headers = { "hue-application-key": apiKey };
    const init = { method, headers, signal: AbortSignal.timeout(5000) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseURL}${path}`, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { data: await res.json() };
  };
}

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() || {} : {};
  let ip = config.bridgeIp;
  if (!ip) {
    const [bridge] = await discoverBridges();
    ip = bridge ? bridge.internalipaddress : null;
    if (!ip) {
      return { ok: false, message: "No Hue bridge found on the network. Press Scan, or enter the bridge IP." };
    }
  }
  if (!config.apiKey) {
    return {
      ok: false,
      message: `Found the bridge at ${ip}. Press the link button on the bridge and save to create an API key.`,
    };
  }
  try {
    const client = makeClient(`http://${ip}`, config.apiKey);
    try {
      await client("GET", "/clip/v2/resource/light");
    } catch (err) {
      // Older bridges only speak the v1 API.
      if (err.message === "HTTP 404") await client("GET", "/api/username/lights");
      else throw err;
    }
    return { ok: true, message: `Connected to the Hue bridge at ${ip}.` };
  } catch (err) {
    if (err.message === "HTTP 403" || err.message === "HTTP 401") {
      return { ok: false, message: "The bridge rejected the API key. Press the link button and save again to create a new key." };
    }
    return { ok: false, message: `Could not reach the Hue bridge at ${ip}: ${err.message}` };
  }
}

async function createApiKey(ip) {
  const res = await fetch(`http://${ip}/api`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ devicetype: "doimus", generateclientkey: true }),
    signal: AbortSignal.timeout(5000),
  });
  const data = (await res.json())[0];
  if (data.success) return data.success.username;
  if (data.error && data.error.type === 101) return null;
  throw new Error(data.error ? data.error.description : "Unknown error");
}

async function fetchAll(client) {
  const [lights, sensors] = await Promise.all([
    client("GET", "/clip/v2/resource/light").catch(() => null),
    client("GET", "/clip/v2/resource/sensor").catch(() => null),
  ]);

  const result = { lights: null, sensors: null };

  for (const [key, res, legacyPath] of [
    ["lights", lights, "/api/username/lights"],
    ["sensors", sensors, "/api/username/sensors"],
  ]) {
    if (res && res.data && res.data.data) {
      result[key] = res.data.data;
    } else {
      try {
        result[key] = (await client("GET", legacyPath)).data;
      } catch {}
    }
  }

  return result;
}

async function pollDevice(client, api) {
  try {
    const res = await fetchAll(client);
    if (res.lights) {
      const lights = toEntries(res.lights);
      for (const [id, light] of lights) {
        const lid = typeof id === "string" ? id : light.id;
        const deviceId = `hue-light-${lid}`;
        if (registeredDevices.has(deviceId)) {
          api.updateDeviceState(deviceId, hueLightToState(light));
        }
      }
    }
    if (res.sensors) {
      const sensors = toEntries(res.sensors);
      for (const [id, sensor] of sensors) {
        const sid = typeof id === "string" ? id : sensor.id;
        const deviceId = `hue-sensor-${sid}`;
        if (registeredDevices.has(deviceId)) {
          api.updateDeviceState(deviceId, hueSensorToState(sensor));
        }
      }
    }
  } catch (err) {
    log("debug", `Poll error: ${err.message}`);
  }
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Hue] ${msg}`);

    api.onAction(async (action) => {
      if (action === "discover") return { candidates: await discoverCandidates() };
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    let ip = config.bridgeIp;
    if (!ip) {
      log("info", "Discovering Hue bridge...");
      const [bridge] = await discoverBridges();
      ip = bridge ? bridge.internalipaddress : null;
      if (!ip) {
        log("error", "No Hue bridge found. Enter the IP manually.");
        return;
      }
      log("info", `Found Hue bridge at ${ip}`);
    }

    let apiKey = config.apiKey;
    if (!apiKey) {
      log("info", "No API key set. Press the link button on your Hue bridge, then apply config.");
      try {
        apiKey = await createApiKey(ip);
        if (apiKey) {
          // The key is a full-control credential for every light on the bridge.
          // It is never logged — the user reads it from the config field, which
          // the schema already marks format: "password".
          log("info", "Created a new API key for the bridge.");
          log("warn", "Save this API key in the plugin config for future use.");
        } else {
          log("warn", "Link button not pressed. Set apiKey in config after pressing it.");
          return;
        }
      } catch (err) {
        log("error", `Failed to create API key: ${err.message}`);
        return;
      }
    }

    const client = makeClient(`http://${ip}`, apiKey);

    const res = await fetchAll(client);
    let lightCount = 0;
    let sensorCount = 0;

    if (res.lights) {
      const lights = toEntries(res.lights);
      for (const [id, light] of lights) {
        const lid = typeof id === "string" ? id : light.id;
        if (!lid) continue;
        const deviceId = `hue-light-${lid}`;
        const name = light.name || light.metadata?.name || `Hue Light ${lid}`;

        api.registerDevice({
          id: deviceId,
          name,
          type: "light",
          capabilities: lightCaps(light),
          state: hueLightToState(light),
        });
        registeredDevices.set(deviceId, { kind: "light", id: lid });
        lightCount++;
      }
    }

    const excludeIds = new Set(
      (config.excludeSensorIds || "").split(",").map((s) => s.trim()).filter(Boolean)
    );

    if (res.sensors) {
      const sensors = toEntries(res.sensors);
      for (const [id, sensor] of sensors) {
        const sid = typeof id === "string" ? id : sensor.id;
        if (!sid || excludeIds.has(sid)) continue;
        const deviceId = `hue-sensor-${sid}`;
        const name = sensor.name || sensor.metadata?.name || `Hue Sensor ${sid}`;

        api.registerDevice({
          id: deviceId,
          name,
          type: "sensor",
          capabilities: sensorCaps(sensor),
          state: hueSensorToState(sensor),
        });
        registeredDevices.set(deviceId, { kind: "sensor", id: sid });
        sensorCount++;
      }
    }

    log("info", `Registered ${lightCount} light(s) and ${sensorCount} sensor(s)`);

    await pollDevice(client, api);

    const interval = (config.pollInterval || 10) * 1000;
    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await pollDevice(client, api);
      } finally {
        pollInFlight = false;
      }
    }, interval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const reg = registeredDevices.get(deviceId);
      if (!reg || reg.kind !== "light") return;

      try {
        const body = {};
        if (key === "on") body.on = value === true;
        else if (key === "brightness") body.bri = doimusToBri(Number(value));
        else if (key === "color_temp") body.ct = doimusToCt(Number(value));
        else if (key === "hue") body.hue = Math.round((Number(value) / 360) * 65535);
        else if (key === "saturation") body.sat = Math.round((Number(value) / 100) * 254);

        await client("PUT", `/api/${apiKey}/lights/${reg.id}/state`, body);
        api.updateDeviceState(deviceId, { [key]: value });
      } catch (err) {
        log("error", `Command error for ${deviceId}: ${err.message}`);
      }
    });

    log("info", "Hue plugin started");
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    registeredDevices.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
