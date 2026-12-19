# doimus-hue

Philips Hue bridge and Hue-compatible devices via local API.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-hue", "source": "github", "native": true`
2. Press the link button on your Hue bridge, then save the plugin config (leave `apiKey` empty — it will auto-generate).

## Config

| Field | Type | Description |
|---|---|---|
| `bridgeIp` | string | Hue bridge IP (leave empty for auto-discovery) |
| `apiKey` | string | API key (auto-generated on first run with link button) |
| `pollInterval` | int | Poll interval in seconds (default: 10) |
| `excludeSensorIds` | string | Comma-separated sensor IDs to skip |

## Devices

Auto-discovers lights and sensors from the Hue bridge:

| Device | Capabilities |
|---|---|
| Light | `on`, `brightness`, `color_temp`, `hue`, `saturation` |
| Motion sensor | `motion`, `battery`, `online` |
| Temperature sensor | `temperature`, `battery`, `online` |
| Light level sensor | `illuminance`, `battery`, `online` |
| Contact sensor | `contact`, `battery`, `online` |

Based on [homebridge-hue](https://github.com/ebaauw/homebridge-hue) (Apache-2.0).

## License

Released under the [Apache License 2.0](LICENSE.md).
The Doimus name and logo are trademarks and are not licensed under this license.
