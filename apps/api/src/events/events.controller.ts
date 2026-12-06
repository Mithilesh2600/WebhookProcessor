import {
  Controller,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { EventsService } from './events.service';

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  list(@Query('limit') limit?: string): Promise<unknown[]> {
    return this.events.list(limit);
  }

  @Get(':eventId/attempts')
  attempts(@Param('eventId') eventId: string): Promise<unknown[]> {
    return this.events.attempts(eventId);
  }

  @Post(':eventId/retry')
  retry(@Param('eventId') eventId: string): Promise<{
    eventId: string;
    status: string;
  }> {
    return this.events.retry(eventId);
  }
}
