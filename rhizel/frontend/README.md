# rhizel

The Rhizel server: trace collector and analyser UI for Node.js backends instrumented with [`@rhizel/node-tracer`](../../sdks/node-tracer).

```bash
npx rhizel                  # http://localhost:4300
docker run -p 4300:4300 -v rhizel-data:/data rhizel
```

The UI has Overview (live KPIs and charts), Traces (call trees, flame graph, input/output per call), Errors, Incidents (ServiceNow) and Hotspots pages.

Configuration and deployment: [docs/deployment.md](../../docs/deployment.md).
