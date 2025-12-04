import { Module, Global } from '@nestjs/common';
import { redisProvider } from 'src/shared/clients/redis.client';

@Global()
@Module({
  providers: [redisProvider],
  exports: [redisProvider],
})
export class SharedModule {}
