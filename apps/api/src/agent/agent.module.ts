import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ConfigsModule } from '../configs/configs.module';
import { ReportsModule } from '../reports/reports.module';
import { AgentController } from './agent.controller';
import { AgentService } from './agent.service';

@Module({
  imports: [PrismaModule, ConfigsModule, ReportsModule],
  providers: [AgentService],
  controllers: [AgentController],
})
export class AgentModule {}
