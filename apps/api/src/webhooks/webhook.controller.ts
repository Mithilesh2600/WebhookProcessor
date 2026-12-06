import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { WebhookService } from './webhook.service';

@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhooks: WebhookService) {}

  @Post()
  @HttpCode(202)
  ingest(@Body() body: unknown): Promise<{ accepted: true; eventId: string }> {
    return this.webhooks.ingest(body);
  }
}
