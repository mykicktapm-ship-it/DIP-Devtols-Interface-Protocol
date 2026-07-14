# DIP Console Bridge

The translator can inject a safe `window.DIP` helper into every new document through CDP `Page.addScriptToEvaluateOnNewDocument`. The bridge is disabled by default and can be enabled with either:

```bash
DIP_CONSOLE_BRIDGE=1 node translator/index.js
scripts/start_recon.sh --console-bridge
```

Optional binding transport can be enabled with `DIP_CONSOLE_BRIDGE_BINDING=1` or `scripts/start_recon.sh --console-bridge-binding`. When binding is disabled, the page sends bridge events with:

```js
console.debug("__DIP_EVENT__", JSON.stringify(event))
```

The translator listens for `Runtime.consoleAPICalled` and `Runtime.bindingCalled`, validates the `dip.console.v1` schema, and forwards accepted events to Go `/api/events` as `source: "dip-console"`.

## Security model

The console bridge does **not** execute arbitrary commands. It exposes only the allowlisted methods below, and `DIP.send(type, payload)` only accepts these event types:

- `inspect`
- `heap`
- `network`
- `flags`
- `custom`

Any future command that changes browser or target state must be added to an explicit allowlist and routed through an approve-flow before execution.

## Commands

### `DIP.inspect(selector)`

Collects bounded metadata for the first DOM element matching `selector`.

Request schema:

```json
{
  "selector": "string, required, max 512 chars"
}
```

Event payload schema:

```json
{
  "ok": true,
  "selector": "string",
  "found": true,
  "tag": "string",
  "id": "string",
  "classes": "string, max 256 chars",
  "text": "string, max 500 chars",
  "rect": {
    "x": 0,
    "y": 0,
    "width": 0,
    "height": 0
  },
  "attributes": [
    { "name": "string", "value": "string, max 300 chars" }
  ]
}
```

Failure payloads use `ok: false` and include `error` or `found: false`.

### `DIP.heap()`

Reports browser-exposed heap counters when `performance.memory` is available.

Event payload schema:

```json
{
  "memory": {
    "jsHeapSizeLimit": 0,
    "totalJSHeapSize": 0,
    "usedJSHeapSize": 0
  }
}
```

If the browser does not expose these counters, `memory` is `null`.

### `DIP.network()`

Reports the last 100 resource timing entries from `performance.getEntriesByType("resource")`.

Event payload schema:

```json
{
  "entries": [
    {
      "name": "string, max 500 chars",
      "initiatorType": "string",
      "duration": 0,
      "transferSize": 0,
      "encodedBodySize": 0,
      "decodedBodySize": 0
    }
  ]
}
```

### `DIP.flags()`

Reports bridge metadata and the exposed command list.

Event payload schema:

```json
{
  "bridge": true,
  "version": 1,
  "binding": false,
  "allowedTypes": ["inspect", "heap", "network", "flags", "custom"],
  "commands": [
    "DIP.inspect(selector)",
    "DIP.heap()",
    "DIP.network()",
    "DIP.flags()",
    "DIP.send(type, payload)"
  ]
}
```

### `DIP.send(type, payload)`

Sends a custom allowlisted event. The method rejects non-allowlisted types and emits a `custom` failure event instead.

Request schema:

```json
{
  "type": "inspect | heap | network | flags | custom",
  "payload": "object preferred; primitives are wrapped as { value }"
}
```

Envelope emitted by all commands:

```json
{
  "schema": "dip.console.v1",
  "type": "inspect | heap | network | flags | custom",
  "ts": 0,
  "href": "string",
  "payload": {}
}
```
