import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TrialRequest } from './trial-request.entity';
import { TrialRequestsController } from './trial-requests.controller';
import { TrialRequestsService } from './trial-requests.service';

@Module({
  imports: [TypeOrmModule.forFeature([TrialRequest])],
  providers: [TrialRequestsService],
  controllers: [TrialRequestsController],
  exports: [TrialRequestsService],
})
export class TrialRequestsModule {}
