import { Module } from '@nestjs/common';
import { ApiController } from './api.controller';
import { Db } from './db';
import { OrdersService } from './orders.service';
import { ProjectorService } from './projector.service';
import { ProviderService } from './provider.service';
import { StreamService } from './stream.service';
import { SweeperService } from './sweeper.service';

@Module({
  controllers: [ApiController],
  providers: [Db, ProviderService, OrdersService, SweeperService, ProjectorService, StreamService],
})
export class AppModule {}
