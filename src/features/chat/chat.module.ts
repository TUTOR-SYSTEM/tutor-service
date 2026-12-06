import { Module } from '@nestjs/common';
import { ChatGateway } from './chat.gateway';
import { ChatController } from './chat.controller';
import { ConversationService } from './conversation.service';
import { MessageService } from './message.service';
import { JwtModule } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { resolveJwtAccessSecret } from '../../packages/configs/jwt-sign.config';

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: resolveJwtAccessSecret(config) }),
    }),
  ],
  controllers: [ChatController],
  providers: [ChatGateway, ConversationService, MessageService],
  exports: [ChatGateway, ConversationService, MessageService],
})
export class ChatModule {}
