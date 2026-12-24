import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { MetricsService } from './metrics.service';

@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metricsService: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const { method, route, url } = http.getRequest<Request>();
    const path = route?.path || url;
    if (path === '/metrics') return next.handle();

    const start = Date.now();
    const record = (status: number) =>
      this.metricsService.recordHttpRequest(method, path, status, (Date.now() - start) / 1000);

    return next.handle().pipe(
      tap({
        next: () => record(http.getResponse<Response>().statusCode),
        error: (error) => record(error.status || 500),
      }),
    );
  }
}
