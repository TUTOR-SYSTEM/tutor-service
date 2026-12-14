import { Global, Module } from '@nestjs/common';

import { FileAccessService } from './file-access.service';
import { PrismaService } from './prisma.service';

@Global()
@Module({
  providers: [PrismaService, FileAccessService],
  exports: [PrismaService, FileAccessService],
})
export class DatabaseModule {}
