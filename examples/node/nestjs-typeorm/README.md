# Example: NestJS + TypeORM

A billing API on NestJS 11 and TypeORM (in-memory sql.js). One line in `src/main.ts` instruments it:

```ts
rhizel.instrumentTypeORM(typeorm);
const app = await NestFactory.create(AppModule);
rhizel.instrumentNest(app);
```

Traces show controller → service → handler → repository → EntityManager → QueryBuilder → SQL, with the SQL text and parameters.

```bash
npm run example:nest   # http://localhost:3002
curl localhost:3002/orders/invoice/1
curl -XPOST localhost:3002/orders -H 'content-type: application/json' -d '{"userId":1,"amount":-1}'   # a traced 400
```

The Express example's `POST /api/checkout/:userId` calls this app over HTTP; its traces here show "Called by orders-api" and link back to the caller.

## Heavy endpoint

`GET /orders/audit?limit=300` loads each of 300 seeded orders with its own query (a real TypeORM N+1), applies the customer's discount and runs a risk check that fails for some refunds. Rhizel folds the repeated calls and their SQL into rows marked ×N.
