import Redis from 'ioredis';
import { Provider } from '@nestjs/common';

export const redisProvider: Provider = {
  provide: 'REDIS_CLIENT',
  useFactory: () => {
    const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
    
    redis.on('connect', () => console.log('Redis connection succesfull'));
    redis.on('error', (err) => console.error('Error from redis', err.message));
    return redis;
  },
};