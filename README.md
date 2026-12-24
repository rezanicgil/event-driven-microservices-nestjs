# Order workflow with NestJS and RabbitMQ

Four services process an order together: order, payment, stock and notification. Each one has its own PostgreSQL database, and they talk through RabbitMQ.

The interesting part is what happens when something goes wrong. [The tests](tests/delivery.test.mjs) start all four services with a real broker and real databases, and [run on GitHub](https://github.com/rezanicgil/event-driven-microservices-nestjs/actions/workflows/delivery.yml) when a service changes.

| What goes wrong | What the test checks |
| --- | --- |
| The same event is delivered six times | One payment, one reservation, two notifications |
| 60 orders arrive at once for the last 50 monitors | Exactly 50 are reserved, 10 are told it is out of stock |
| RabbitMQ is down when the order is placed | The order is accepted and processed after RabbitMQ returns |

All three failed before [this change](https://github.com/rezanicgil/event-driven-microservices-nestjs/pull/1). One order had six payments, 60 monitors were reserved out of 50, and the order service stopped answering when RabbitMQ was down.

[The project on my site](https://www.rezan.dev/project/event-driven-order-workflow) · [One order, two event deliveries](https://www.rezan.dev/blog/one-order-two-event-deliveries)

```mermaid
flowchart LR
  C[Client] -->|HTTP| O[Order]
  O -->|order.created| B{{RabbitMQ}}
  B --> P[Payment]
  B --> S[Stock]
  P -->|payment.*| N[Notification]
  S -->|inventory.*| N
```

Payment and stock work on the same order independently. Each one announces its result through RabbitMQ, and the notification service records it.

## How it works

**The order and its event are saved together.** The [order service](services/order-service/src/orders/orders.service.ts) writes both in one transaction. A [relay](services/order-service/src/orders/outbox.relay.ts) sends the saved events to RabbitMQ and marks one as sent only after the broker confirms it. A crash in between means the event is sent twice, never lost.

**A repeated event changes nothing.** Every event keeps its ID when it is sent again.

- [Payment](services/payment-service/src/payments/payments.service.ts) has a unique order ID, so a second insert does nothing.
- [Stock](services/inventory-service/src/inventory/inventory.service.ts) stores one decision per order, in the same transaction as the reservations.
- [Notification](services/notification-service/src/notifications/notifications.service.ts) has a unique event ID.

**Only the order service needs an outbox.** Payment and stock acknowledge `order.created` after the broker has confirmed their own result. If they stop before that, RabbitMQ delivers `order.created` again and they publish the stored result. An HTTP request has nobody to deliver it again, so the order service has to save the event itself.

**Checking and reserving stock is one statement.** Reading the stock first and writing it later lets two orders take the last unit. The `UPDATE` has the check in its `WHERE`, and an order with several products reserves all of them or none.

**A message that fails twice is set aside.** It goes to `dead-letter-queue` instead of blocking the others or disappearing. Services reconnect by themselves when RabbitMQ returns.

## Limits

- The payment processor and the notifications are simulated. A payment fails one time in five. A real processor would need the order ID as its idempotency key.
- Payment and stock do not wait for each other. Nothing releases the stock when the payment fails, and the order's own status stays `PENDING`.
- The order API trusts the prices in the request.
- TypeORM creates the tables at startup. A production system would use migrations.
- I have not measured throughput.

A smaller version of the same idea is in [examples/transactional-outbox](examples/transactional-outbox): one file without NestJS, with tests for a failed event insert and a lost acknowledgement.

## Run it

You need Docker.

```bash
docker compose up -d --build
node --test tests/delivery.test.mjs   # Node.js 22, no packages to install
```

Or place an order yourself:

```bash
curl -X POST http://localhost:3001/orders \
  -H "Content-Type: application/json" \
  -d '{"userId": "user-123", "items": [{"productId": "PROD-001", "productName": "Laptop", "quantity": 1, "price": 999.99}]}'
```

| Read the result | |
| --- | --- |
| Order | `GET localhost:3001/orders/{orderId}` |
| Payment | `GET localhost:3002/payments/order/{orderId}` |
| Products and reservations | `GET localhost:3003/inventory/products`, `GET localhost:3003/inventory/reservations/order/{orderId}` |
| Notifications | `GET localhost:3004/notifications/order/{orderId}` |

If a service reports `PRECONDITION_FAILED` for a queue, the broker still has queues from an older version. `docker compose down -v` removes them together with the demo data.

## Events

| Event | From | To |
| --- | --- | --- |
| `order.created` | Order | Payment, stock |
| `payment.completed`, `payment.failed` | Payment | Notification |
| `inventory.reserved`, `inventory.out_of_stock` | Stock | Notification |

## Monitoring

Every service has Prometheus metrics at `/metrics`. The Compose file also starts Prometheus on port 9090, Grafana on port 3000 with a dashboard for the four services, and the RabbitMQ screen on port 15672. The user names and passwords are in [docker-compose.yml](docker-compose.yml) and are for local use only.

## License

[MIT](LICENSE)
