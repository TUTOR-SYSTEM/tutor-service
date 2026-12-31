import { Module } from '@nestjs/common';
import { ApiRoutesRpcController } from './api-routes.rpc.controller';
import { ApiRoutesRepository } from './api-routes.repository';
import { ApiRoutesService } from './api-routes.service';
import { UserModule } from '../user/user.module';

@Module({
  imports: [UserModule],
  controllers: [ApiRoutesRpcController],
  providers: [ApiRoutesService, ApiRoutesRepository],
})
export class ApiRoutesModule {}
