import { Module } from '@nestjs/common';
import { DatabaseService } from './database/database.service';
import { EventsController } from './events/events.controller';
import { EventsService } from './events/events.service';
import { HealthController } from './health.controller';
import { WebhookController } from './webhooks/webhook.controller';
import { WebhookService } from './webhooks/webhook.service';

@Module({
  controllers: [WebhookController, EventsController, HealthController],
  providers: [DatabaseService, WebhookService, EventsService],
})
export class AppModule {}
