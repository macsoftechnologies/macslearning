import {
  Controller,
  Get,
  Put,
  Body,
  Headers,
  Param,
  UseGuards,
  Request,
  Post,
  Query,
} from '@nestjs/common';
import { PaymentService } from './payment.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';

@Controller('payments')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Get('super-admin')
  @Roles('SUPER_ADMIN')
  @RequirePermissions(PERMISSIONS.TRACK_FINANCE)
  async getSuperAdminPayments(@Query() query: PaginationQueryDto) {
    return this.paymentService.getSuperAdminPayments(query);
  }

  @Get()
  @Roles('ORG_USER', 'FINANCE')
  async getAllPayments(
    @Request() req: any,
    @Query() query: PaginationQueryDto,
  ) {
    return this.paymentService.getAllPayments(req.user.organizationId, query);
  }

  @Get('my-payments')
  @Roles('STUDENT')
  async getMyPayments(@Request() req: any, @Query() query: PaginationQueryDto) {
    return this.paymentService.getMyPayments(
      req.user.organizationId,
      req.user.userId,
      query,
    );
  }

  @Get('config')
  @Roles('ORG_USER', 'FINANCE', 'SUPER_ADMIN')
  async getPaymentConfig(@Request() req: any) {
    return this.paymentService.getPaymentConfig(req.user.organizationId);
  }

  @Put('config')
  @Roles('ORG_USER', 'SUPER_ADMIN')
  async updatePaymentConfig(@Request() req: any, @Body() body: any) {
    return this.paymentService.updatePaymentConfig(req.user.organizationId, body);
  }

  @Post(':id/generate-invoice')
  @Roles('STUDENT', 'ORG_USER', 'FINANCE', 'SUPER_ADMIN')
  async generateInvoice(@Request() req: any, @Param('id') paymentId: string) {
    return this.paymentService.generateInvoice(
      req.user.organizationId,
      req.user.userId,
      paymentId,
      req.user.userType,
    );
  }
}

@Controller('payments/webhook')
export class StripeWebhookController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post('stripe')
  async handleStripeWebhook(
    @Request() req: any,
    @Headers('stripe-signature') signature: string,
  ) {
    if (!req.rawBody) {
      throw new (await import('@nestjs/common')).BadRequestException(
        'Raw request body is required for Stripe webhook signature verification',
      );
    }
    return this.paymentService.handleStripeWebhook(req.rawBody, signature);
  }
}
