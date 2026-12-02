import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Conversation, ConversationSchema } from '../conversations/schemas/conversation.schema';
import { BillingModule } from '../billing/billing.module';
import { TrialRequestsModule } from '../trial-requests/trial-requests.module';
import { PlatformController } from './platform.controller';
import { PlatformService } from './platform.service';

@Module({
  imports: [MongooseModule.forFeature([{ name: Conversation.name, schema: ConversationSchema }]), BillingModule, TrialRequestsModule],
  controllers: [PlatformController],
  providers: [PlatformService],
})
export class PlatformModule {}
