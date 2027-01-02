import { Module } from '@nestjs/common';
import { PrismaModule } from '../models/prisma/prisma.module';
import { WeekmapController } from './weekmap.controller';
import { WeekmapService } from './weekmap.service';

@Module({
  imports: [PrismaModule],
  controllers: [WeekmapController],
  providers: [WeekmapService],
})
export class WeekmapModule {}
