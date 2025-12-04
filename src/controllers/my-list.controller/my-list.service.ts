import { Injectable, Inject } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import Redis from 'ioredis';
import { Model } from 'mongoose';
import { MyList } from 'src/shared/schemas/my-list.schema';
import { Movie } from 'src/shared/schemas/movie.schema';
import { AddToListDto } from 'src/shared/dtos/add-to-list.dto';
import { RemoveFromListDto } from 'src/shared/dtos/remove-from-list.dto';

@Injectable()
export class MyListService {
  constructor(
    @InjectModel(MyList.name) private readonly myListModel: Model<MyList>,
    @InjectModel(Movie.name) private readonly movieModel: Model<Movie>,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {}

  private myListKey(userId: string) {
    return `mylist:${userId}`;
  }
  private contentKey(contentId: string) {
    return `content:${contentId}`;
  }

  async addToList(dto: AddToListDto) {
    const { userId, contentId, type } = dto;
    const timestamp = Date.now();

    let list = await this.myListModel.findOne({ userId });
    if (!list) list = new this.myListModel({ userId, items: [] });

    const exists = list.items.some(i => i.contentId.toString() === contentId);
    if (exists) return { message: 'Already exists in list' };

    list.items.push({ contentId, type, addedAt: new Date(timestamp) });
    await list.save();

    const zkey = this.myListKey(userId);

    await this.redis.zadd(zkey, timestamp.toString(), contentId);

    const cacheKey = this.contentKey(contentId);
    const cached = await this.redis.get(cacheKey);

    if(!cached) {
      const movie = await this.movieModel.findById(contentId).lean();

      if (movie) {
        await this.redis.set(cacheKey, JSON.stringify({ ...movie, type }), 'EX', 60 * 60 * 24); // 24h TTL

        console.log("added cache in the redis.//////");
      }
    }

    console.log(`Added ${contentId} for user ${userId}`);
    return { message: 'Added successfully' };
  }

  async removeFromList(dto: RemoveFromListDto) {
    const { userId, contentId } = dto;

    const list = await this.myListModel.findOne({ userId });
    if (!list) return { message: 'List not found' };

    list.items = list.items.filter(i => i.contentId.toString() !== contentId);
    await list.save();

    //update redis
    const zkey = this.myListKey(userId);
    await this.redis.zrem(zkey, contentId);

    console.log(`Removed ${contentId} from user ${userId}`);
    return { message: 'Removed successfully' };
  }

async getList(userId: string, page = 1, limit = 10) {
    const zkey = this.myListKey(userId);
    const start = (page - 1) * limit;
    const stop = start + limit - 1;

    // get IDs from Redis sorted set (newest first)
    const ids = await this.redis.zrevrange(zkey, start, stop); // returns array of contentId strings

    if (!ids || ids.length === 0) {
      const list = await this.myListModel.findOne({ userId }).lean();
      if (!list) return { total: 0, page, items: [] };

      const pipeline = this.redis.pipeline();
      list.items.forEach(it => pipeline.zadd(zkey, new Date(it.addedAt).getTime().toString(), it.contentId.toString()));
      await pipeline.exec();

      const slice = list.items.slice(start, start + limit);
      // map to simple objects (could fetch movie records too)
      return { total: list.items.length, page, items: slice.map(s => ({ contentId: s.contentId, type: s.type, addedAt: s.addedAt })) };
    }

    // Pipeline HGETs or GETs to fetch cached content metadata
    const pipeline = this.redis.pipeline();
    ids.forEach(id => pipeline.get(this.contentKey(id))); // we used GET for content cache
    const results = await pipeline.exec();

    const items = [];
    const missingIds = [];

    for (let i = 0; i < results.length; i++) {
      const [err, res] = results[i];
      if (err || !res) {
        missingIds.push(ids[i]);
        items.push(null); // placeholder
      } else {
        try {
          if(typeof res === "string") items.push(JSON.parse(res));
        } catch (e) {
          items.push(null);
          missingIds.push(ids[i]);
        }
      }
    }

    if (missingIds.length > 0) {
      const docs = await this.movieModel.find({ _id: { $in: missingIds } }).lean();
      const setPipe = this.redis.pipeline();
      // map docs by id
      const docMap = new Map<string, any>();
      docs.forEach(d => docMap.set(String(d._id), d));
      // fill missing slots
      for (let i = 0; i < ids.length; i++) {
        if (!items[i]) {
          const id = ids[i];
          const doc = docMap.get(id);
          if (doc) {
            items[i] = { ...doc }; // you can include type if needed
            setPipe.set(this.contentKey(id), JSON.stringify(items[i]), 'EX', 60 * 60 * 24);
          } else {
            // no doc found (maybe content deleted) — keep a placeholder
            items[i] = { contentId: id, missing: true };
          }
        }
      }
      await setPipe.exec();
    }

    const total = await this.redis.zcard(zkey);
    return { total, page, items };
  }
}
