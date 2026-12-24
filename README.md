# Order workflow with NestJS and RabbitMQ

Four services process an order together: order, payment, stock and notification. Each one has its own PostgreSQL database, and they talk through RabbitMQ.

The interesting part is what happens when something goes wrong. [The tests](tests/delivery.test.mjs) start all four services with a real broker and real databases, and [run on GitHub](https://github.com/rezanicgil/event-driven-microservices-nestjs/actions/workflows/delivery.yml) when a service changes.

| What goes wrong | What the test checks |
| --- | --- |
| The same event is delivered six times, later or all at once | One payment, one reservation, two notifications |
| 60 orders arrive at once for the last 50 monitors | Exactly 50 are reserved, 10 are told it is out of stock |
| RabbitMQ is down when the order is placed, or when the order service starts | The order is accepted and processed after RabbitMQ returns |
| The payment database is down for eight seconds | The order waits and is paid once |
| Three services are killed while they process 20 orders | Every order finishes once |
| A client sends the same request twice with one `Idempotency-Key` | One order |
| The payment is declined after the stock was reserved | The order is cancelled and the stock comes back, once, even if the cancellation is delivered six times |
| The payment goes through but the product is sold out | The order is cancelled and the payment is refunded |

The first version failed most of these. One order had six payments, 60 monitors were reserved out of 50, and an order was left without a payment after a short database outage. Three pull requests show each failing test next to its fix: [repeated messages](https://github.com/rezanicgil/event-driven-microservices-nestjs/pull/1), [outages and repeated requests](https://github.com/rezanicgil/event-driven-microservices-nestjs/pull/2), [cancelled orders](https://github.com/rezanicgil/event-driven-microservices-nestjs/pull/4).

[The project on my site](https://www.rezan.dev/project/event-driven-order-workflow) · [One order, two event deliveries](https://www.rezan.dev/blog/one-order-two-event-deliveries)

```mermaid
flowchart LR
  C[Client] -->|HTTP| O[Order]
  O -->|order.created, order.cancelled| B{{RabbitMQ}}
  B --> P[Payment]
  B --> S[Stock]
  P -->|payment.*| N[Notification]
  S -->|inventory.*| N
  P -->|payment.*| O
  S -->|inventory.*| O
```

Payment and stock work on the same order at the same time. Each one announces its result through RabbitMQ. The notification service records it, and the order service waits for both before it decides.

## How it works

**The order and its event are saved together.** The [order service](services/order-service/src/orders/orders.service.ts) writes both in one transaction. A [relay](services/order-service/src/orders/outbox.relay.ts) sends the saved events to RabbitMQ and marks one as sent only after the broker confirms it. A crash in between means the event is sent twice, never lost.

**A repeated event changes nothing.** Every event keeps its ID when it is sent again.

- [Payment](services/payment-service/src/payments/payments.service.ts) has a unique order ID, so a second insert does nothing.
- [Stock](services/inventory-service/src/inventory/inventory.service.ts) stores one decision per order, in the same transaction as the reservations.
- [Notification](services/notification-service/src/notifications/notifications.service.ts) has a unique event ID.

**A repeated request places one order.** The client sends an `Idempotency-Key` header. The order service saves the key in the same transaction as the order, so a second request with that key gets the first order back. The same key with a different order is refused with 409.

**Only the order service needs an outbox.** Payment and stock acknowledge `order.created` after the broker has confirmed their own result. If they stop before that, RabbitMQ delivers `order.created` again and they publish the stored result. An HTTP request has nobody to deliver it again, so the order service has to save the event itself.

**A failed order is undone, not left half done.** There is no transaction across four databases, so each step has a step that takes it back. The [order service](services/order-service/src/orders/orders.service.ts) records both answers under a row lock. If both are yes, the order is `COMPLETED`. If one is no, it becomes `CANCELLED` and `order.cancelled` is saved in the same transaction. Stock then releases its reservation, and payment refunds what it took. Both change only rows that are still open, so a repeated cancellation does nothing.

**Checking and reserving stock is one statement.** Reading the stock first and writing it later lets two orders take the last unit. The `UPDATE` has the check in its `WHERE`, and an order with several products reserves all of them or none.

**A failed message is tried again every five seconds, for five minutes.** It waits in a retry queue, so it does not block the others. After that it goes to `dead-letter-queue`. Services reconnect by themselves when RabbitMQ returns.

## Limits

- The payment processor and the notifications are simulated. The card declines any order above 5,000. A real processor would need the order ID as its idempotency key, for the payment and for the refund.
- A notification can go out twice if the service stops after sending it and before saving that it did. A real provider would need the event ID as its idempotency key.
- Nothing reads `dead-letter-queue`. After an outage longer than five minutes, someone has to move the messages back.
- A request without an `Idempotency-Key` that is sent twice places two orders.
- If an answer ends up in `dead-letter-queue`, its order stays `PENDING` until the message is moved back. There is no timeout.
- A customer is told about the payment and the stock, but gets no separate message about a refund.
- The order API trusts the prices and the product names in the request. Stock is found by `productId` alone.
- TypeORM creates the tables at startup. A production system would use migrations.
- I have not measured throughput.

The code that all four services need is in [common](common): the RabbitMQ client, the queue list, metrics, logging and startup. The services themselves hold only their own rules. That means a change to the shared package rebuilds all four, which is fine while they live in one repository.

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
  -H "Idempotency-Key: my-first-order" \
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
| `order.created`, `order.cancelled` | Order | Payment, stock |
| `payment.completed`, `payment.failed` | Payment | Order, notification |
| `inventory.reserved`, `inventory.out_of_stock` | Stock | Order, notification |

## Monitoring

Every service has Prometheus metrics at `/metrics`. The Compose file also starts Prometheus on port 9090, Grafana on port 3000 with a dashboard for the four services, and the RabbitMQ screen on port 15672. The user names and passwords are in [docker-compose.yml](docker-compose.yml) and are for local use only.

## AI tools

I used AI coding assistants for the delivery tests and for the fixes those tests led to.

## License

[MIT](LICENSE)
