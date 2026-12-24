// Runs against the Compose stack, with its real RabbitMQ and PostgreSQL. No dependencies.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test, { before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const ORDERS = 'http://localhost:3001/orders';
const PAYMENTS = 'http://localhost:3002/payments';
const INVENTORY = 'http://localhost:3003/inventory';
const NOTIFICATIONS = 'http://localhost:3004/notifications';

// The management API and the demo credentials from docker-compose.yml.
const BROKER = 'http://localhost:15672/api';
const EXCHANGE = 'microservices.events';
const COPY = 'delivery-test-copy';

async function request(url, body, method = body ? 'POST' : 'GET', headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${url} answered ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const broker = (path, body, method) =>
  request(`${BROKER}${path}`, body, method, {
    authorization: `Basic ${Buffer.from('admin:admin123').toString('base64')}`,
  });

async function until(what, read, { timeout = 60_000 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last instanceof Error ? last : undefined });
}

const orderFor = (productName, quantity = 1) => ({
  userId: 'delivery-test',
  items: [{ productId: productName, productName, quantity, price: 10 }],
});

const placeOrder = (productName, quantity, headers) =>
  request(ORDERS, orderFor(productName, quantity), 'POST', headers);

const deliver = (payload, properties) =>
  broker(`/exchanges/%2F/${EXCHANGE}/publish`, {
    routing_key: 'order.created',
    payload,
    payload_encoding: 'string',
    properties,
  });

const compose = (...command) => execFileSync('docker', ['compose', ...command], { stdio: 'ignore' });

async function outcome(orderId) {
  // Notifications come last in the workflow, so they are read first. Reading all three at
  // once can pair a new notification with the payment or stock from just before it.
  const notifications = await request(`${NOTIFICATIONS}/order/${orderId}`);
  const [payments, reservations] = await Promise.all([
    request(PAYMENTS),
    request(`${INVENTORY}/reservations/order/${orderId}`),
  ]);
  return {
    payments: payments.filter(payment => payment.orderId === orderId).length,
    reservations: reservations.length,
    notifications: notifications.length,
  };
}

/** Payment and stock each announce a result, so a finished order has two notifications. */
const finished = orderId =>
  until(`order ${orderId} to finish`, async () => {
    const result = await outcome(orderId);
    return result.notifications >= 2 && result;
  });

const product = async name => (await request(`${INVENTORY}/products`)).find(item => item.name === name);

before(async () => {
  await until('the services to start', async () => {
    await Promise.all([request(ORDERS), request(PAYMENTS), request(`${INVENTORY}/products`), request(NOTIFICATIONS)]);
    return true;
  });
  // A second queue keeps a copy of every order event, so a test can deliver one again.
  await broker(`/queues/%2F/${COPY}`, { durable: true }, 'PUT');
  await broker(`/bindings/%2F/e/${EXCHANGE}/q/${COPY}`, { routing_key: 'order.created' });
});

test('an order gets one payment, one reservation and two notifications', async () => {
  const order = await placeOrder('Laptop');
  assert.deepEqual(await finished(order.id), { payments: 1, reservations: 1, notifications: 2 });
});

test('an event delivered six times is processed once', async () => {
  const before = await product('Keyboard');
  const order = await placeOrder('Keyboard', 3);
  await finished(order.id);

  const event = await until('the copy of the event', async () => {
    const messages = await broker(`/queues/%2F/${COPY}/get`, { count: 100, ackmode: 'ack_requeue_false', encoding: 'auto' });
    return messages.find(message => JSON.parse(message.payload).payload.orderId === order.id);
  });
  await Promise.all(Array.from({ length: 5 }, () => deliver(event.payload, event.properties)));

  // An order placed after the duplicates shows when the queues have moved past them.
  await finished((await placeOrder('Mouse')).id);
  await sleep(1_000);

  assert.deepEqual(await outcome(order.id), { payments: 1, reservations: 1, notifications: 2 });
  assert.equal((await product('Keyboard')).reservedQuantity, before.reservedQuantity + 3);
});

test('six copies that arrive together are processed once', async () => {
  // Nothing has seen this order yet, so the copies race for the first payment and reservation.
  const orderId = randomUUID();
  const eventId = randomUUID();
  const payload = JSON.stringify({
    eventId,
    eventType: 'order.created',
    timestamp: new Date().toISOString(),
    correlationId: randomUUID(),
    payload: { orderId, ...orderFor('Keyboard', 2), totalAmount: 20, currency: 'USD' },
  });
  const before = await product('Keyboard');

  await Promise.all(Array.from({ length: 6 }, () => deliver(payload, { message_id: eventId, delivery_mode: 2 })));
  await finished(orderId);
  await finished((await placeOrder('Mouse')).id);
  await sleep(1_000);

  assert.deepEqual(await outcome(orderId), { payments: 1, reservations: 1, notifications: 2 });
  assert.equal((await product('Keyboard')).reservedQuantity, before.reservedQuantity + 2);
});

test('a request sent twice with the same Idempotency-Key places one order', async () => {
  const headers = { 'idempotency-key': randomUUID() };
  const [first, second] = await Promise.all([placeOrder('Mouse', 1, headers), placeOrder('Mouse', 1, headers)]);
  assert.equal(second.id, first.id);
  assert.equal((await placeOrder('Mouse', 1, headers)).id, first.id);

  await assert.rejects(placeOrder('Mouse', 2, headers), /answered 409/);
});

test('orders racing for the last units never reserve more than the stock', async () => {
  const monitor = await product('Monitor');
  const left = monitor.quantity - monitor.reservedQuantity;
  const orders = await Promise.all(Array.from({ length: left + 10 }, () => placeOrder('Monitor')));

  const results = await Promise.all(orders.map(order => finished(order.id)));

  assert.equal(results.filter(result => result.reservations === 1).length, left);
  assert.equal((await product('Monitor')).reservedQuantity, monitor.quantity);
});

test('services killed in the middle of the work finish every order once', async () => {
  const consumers = ['payment-service', 'inventory-service', 'notification-service'];
  const before = await product('Mouse');
  const orders = await Promise.all(Array.from({ length: 20 }, () => placeOrder('Mouse')));
  await sleep(500);
  compose('kill', ...consumers);
  compose('start', ...consumers);

  for (const result of await Promise.all(orders.map(order => finished(order.id)))) {
    assert.deepEqual(result, { payments: 1, reservations: 1, notifications: 2 });
  }
  assert.equal((await product('Mouse')).reservedQuantity, before.reservedQuantity + orders.length);
});

test('an order waits while the payment database is down', async () => {
  compose('stop', 'payment-db');
  let order;
  try {
    order = await placeOrder('Headphones');
    await sleep(8_000);
  } finally {
    compose('start', 'payment-db');
  }
  assert.deepEqual(await finished(order.id), { payments: 1, reservations: 1, notifications: 2 });
});

test('an order placed while RabbitMQ is down is delivered when it returns', async () => {
  compose('stop', 'rabbitmq');
  let order;
  try {
    order = await placeOrder('Headphones');
  } finally {
    compose('start', 'rabbitmq');
  }
  assert.deepEqual(await finished(order.id), { payments: 1, reservations: 1, notifications: 2 });
});

test('the order service starts and takes orders while RabbitMQ is down', async () => {
  compose('stop', 'rabbitmq');
  let order;
  try {
    compose('restart', 'order-service');
    order = await until('the order service to take an order', () => placeOrder('Headphones'), { timeout: 30_000 });
  } finally {
    compose('start', 'rabbitmq');
  }
  assert.deepEqual(await finished(order.id), { payments: 1, reservations: 1, notifications: 2 });
});
