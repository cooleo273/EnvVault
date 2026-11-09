import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import {
  type NotificationList,
  type NotificationPreferenceList,
  notificationQuerySchema,
  updateNotificationPreferencesInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import { Authenticated, CurrentPrincipal } from '../auth/auth.decorators.js';
import type { Principal } from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { UuidParam } from '../common/uuid-param.js';
import { NotificationsService } from './notifications.service.js';

/** A signed in person's own notifications; nothing here reads anyone else's. */
@Controller({ path: 'notifications', version: '1' })
@Authenticated()
@UseInterceptors(NoStoreInterceptor)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodValidationPipe(notificationQuerySchema))
    query: z.output<typeof notificationQuerySchema>,
  ): Promise<NotificationList> {
    return this.notifications.list(principal.userId, query);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async readAll(@CurrentPrincipal() principal: Principal): Promise<void> {
    await this.notifications.markAllRead(principal.userId);
  }

  @Get('preferences')
  preferences(@CurrentPrincipal() principal: Principal): Promise<NotificationPreferenceList> {
    return this.notifications.preferences(principal.userId);
  }

  @Put('preferences')
  updatePreferences(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodValidationPipe(updateNotificationPreferencesInputSchema))
    body: z.output<typeof updateNotificationPreferencesInputSchema>,
  ): Promise<NotificationPreferenceList> {
    return this.notifications.updatePreferences(principal.userId, body);
  }

  @Post(':notificationId/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async read(
    @CurrentPrincipal() principal: Principal,
    @UuidParam('notificationId') notificationId: string,
  ): Promise<void> {
    await this.notifications.markRead(principal.userId, notificationId);
  }
}
