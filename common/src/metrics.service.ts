import { Injectable, OnModuleInit } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Histogram, register } from 'prom-client';

const SECONDS = [0.001, 0.005, 0.015, 0.05, 0.1, 0.5, 1, 5];

/** Prometheus adds the name of the service to every metric, as the job it was scraped for. */
@Injectable()
export class MetricsService implements OnModuleInit {
  private readonly httpRequests = new Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests',
    labelNames: ['method', 'path', 'status'],
  });
  private readonly httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'path', 'status'],
    buckets: SECONDS,
  });
  private readonly eventsPublished = new Counter({
    name: 'events_published_total',
    help: 'Total number of events published',
    labelNames: ['event_type'],
  });
  private readonly eventsConsumed = new Counter({
    name: 'events_consumed_total',
    help: 'Total number of events consumed',
    labelNames: ['event_type'],
  });
  private readonly eventProcessing = new Histogram({
    name: 'event_processing_duration_seconds',
    help: 'Duration of event processing in seconds',
    labelNames: ['event_type'],
    buckets: SECONDS,
  });
  private readonly notificationsSent = new Counter({
    name: 'notifications_sent_total',
    help: 'Total number of notifications sent',
    labelNames: ['type', 'template'],
  });

  onModuleInit() {
    collectDefaultMetrics();
  }

  recordHttpRequest(method: string, path: string, status: number, seconds: number) {
    const labels = { method, path, status: String(status) };
    this.httpRequests.inc(labels);
    this.httpDuration.observe(labels, seconds);
  }

  incrementEventsPublished(eventType: string) {
    this.eventsPublished.inc({ event_type: eventType });
  }

  incrementEventsConsumed(eventType: string) {
    this.eventsConsumed.inc({ event_type: eventType });
  }

  observeEventProcessing(eventType: string, seconds: number) {
    this.eventProcessing.observe({ event_type: eventType }, seconds);
  }

  incrementNotificationsSent(type: string, template: string) {
    this.notificationsSent.inc({ type, template });
  }

  getMetrics(): Promise<string> {
    return register.metrics();
  }

  getContentType(): string {
    return register.contentType;
  }
}
