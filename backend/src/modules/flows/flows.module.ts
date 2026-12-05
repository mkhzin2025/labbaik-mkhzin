import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow } from './entities/flow.entity';
import { FlowsService } from './flows.service';
import { FlowsController } from './flows.controller';
import { FlowExportController } from './flow-export.controller';
import { StoresModule } from '../stores/stores.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Flow]),
    StoresModule,
  ],
  providers: [FlowsService],
  controllers: [FlowsController, FlowExportController],
  exports: [FlowsService],
})
export class FlowsModule {}
