import { BadRequestException, Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { SportsMatchSummary } from '../schemas/domain/match-summary.schema';

/** News is read from ESPN Summary payloads; no separate news collection or endpoint is used. */
@Controller('sports/v2/news')
export class SportsNewsController {
  constructor(
    @InjectModel(SportsMatchSummary.name)
    private readonly summaryModel: Model<any>,
  ) {}

  @Get()
  async getNews(
    @Query('competitionId') competitionId?: string,
    @Query('teamId') teamId?: string,
    @Query('limit') limitValue?: string,
    @Query('before') beforeValue?: string,
  ) {
    const limit = this.parseLimit(limitValue);
    const before = beforeValue ? new Date(beforeValue) : undefined;
    if (before && !Number.isFinite(before.getTime())) {
      throw new BadRequestException('Invalid before date.');
    }

    const summaryMatch: Record<string, unknown> = {
      'rawPayload.news.articles.0': { $exists: true },
    };
    if (competitionId?.trim()) summaryMatch.competitionId = competitionId.trim();
    if (before) summaryMatch.lastCollectedAt = { $lte: before };

    const articleMatch: Record<string, unknown> = {};
    if (teamId?.trim()) {
      const id = teamId.trim();
      articleMatch.$or = [
        { 'article.teamIds': id },
        { 'article.teams.id': id },
        { 'article.teams.teamId': id },
      ];
    }

    const [result = { data: [], total: [] }] = await this.summaryModel.aggregate([
      { $match: summaryMatch },
      { $unwind: '$rawPayload.news.articles' },
      {
        $project: {
          _id: 0,
          article: '$rawPayload.news.articles',
          fixtureId: 1,
          espnEventId: 1,
          competitionId: 1,
          collectedAt: '$lastCollectedAt',
        },
      },
      ...(Object.keys(articleMatch).length ? [{ $match: articleMatch }] : []),
      {
        $addFields: {
          _sortPublishedAt: {
            $ifNull: ['$article.published', { $ifNull: ['$article.publishedAt', '$collectedAt'] }],
          },
        },
      },
      {
        $facet: {
          data: [
            { $sort: { _sortPublishedAt: -1 } },
            { $limit: limit },
            {
              $replaceRoot: {
                newRoot: {
                  $mergeObjects: [
                    '$article',
                    {
                      fixtureId: '$fixtureId',
                      espnEventId: '$espnEventId',
                      competitionId: '$competitionId',
                      collectedAt: '$collectedAt',
                    },
                  ],
                },
              },
            },
          ],
          total: [{ $count: 'count' }],
        },
      },
    ]).exec();

    return {
      data: result.data ?? [],
      total: Number(result.total?.[0]?.count ?? 0),
      limit,
    };
  }

  @Get(':articleId')
  async getArticle(@Param('articleId') articleId: string) {
    const [article] = await this.summaryModel.aggregate([
      { $match: { 'rawPayload.news.articles.0': { $exists: true } } },
      { $unwind: '$rawPayload.news.articles' },
      {
        $addFields: {
          _articleId: {
            $toString: {
              $ifNull: [
                '$rawPayload.news.articles.id',
                { $ifNull: ['$rawPayload.news.articles.uid', '$rawPayload.news.articles.links.web.href'] },
              ],
            },
          },
        },
      },
      { $match: { _articleId: articleId } },
      { $limit: 1 },
      {
        $project: {
          _id: 0,
          article: '$rawPayload.news.articles',
          fixtureId: 1,
          espnEventId: 1,
          competitionId: 1,
          collectedAt: '$lastCollectedAt',
        },
      },
      {
        $replaceRoot: {
          newRoot: {
            $mergeObjects: [
              '$article',
              {
                fixtureId: '$fixtureId',
                espnEventId: '$espnEventId',
                competitionId: '$competitionId',
                collectedAt: '$collectedAt',
              },
            ],
          },
        },
      },
    ]).exec();

    if (article) return article;
    throw new NotFoundException('News article not found in collected Summary payloads.');
  }

  private parseLimit(value?: string): number {
    if (value === undefined) return 30;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new BadRequestException('limit must be an integer between 1 and 100.');
    }
    return parsed;
  }
}
