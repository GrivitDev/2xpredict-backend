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
    if (before && !Number.isFinite(before.getTime())) throw new BadRequestException('Invalid before date.');

    const filter: Record<string, unknown> = { 'rawPayload.news.articles.0': { $exists: true } };
    if (competitionId?.trim()) filter.competitionId = competitionId.trim();
    if (before) filter.lastCollectedAt = { $lte: before };

    const summaries = await this.summaryModel.find(filter)
      .sort({ lastCollectedAt: -1 }).limit(250)
      .select('fixtureId espnEventId competitionId rawPayload.news lastCollectedAt')
      .lean().exec();

    const articles = summaries.flatMap((summary: any) =>
      (Array.isArray(summary.rawPayload?.news?.articles) ? summary.rawPayload.news.articles : [])
        .map((article: any) => ({
          ...article,
          fixtureId: summary.fixtureId,
          espnEventId: summary.espnEventId,
          competitionId: summary.competitionId,
          collectedAt: summary.lastCollectedAt,
        })),
    ).filter((article: any) => {
      if (!teamId?.trim()) return true;
      const teamIds = [
        ...(Array.isArray(article.teamIds) ? article.teamIds : []),
        ...(Array.isArray(article.teams) ? article.teams.map((team: any) => String(team?.id ?? team?.teamId ?? '')) : []),
      ].map(String);
      return teamIds.includes(teamId.trim());
    }).sort((a: any, b: any) => new Date(b.published ?? b.publishedAt ?? b.collectedAt).getTime()
      - new Date(a.published ?? a.publishedAt ?? a.collectedAt).getTime());

    return { data: articles.slice(0, limit), total: articles.length, limit };
  }

  @Get(':articleId')
  async getArticle(@Param('articleId') articleId: string) {
    const summaries = await this.summaryModel.find({ 'rawPayload.news.articles.0': { $exists: true } })
      .sort({ lastCollectedAt: -1 }).limit(500)
      .select('fixtureId espnEventId competitionId rawPayload.news lastCollectedAt')
      .lean().exec();
    for (const summary of summaries as any[]) {
      const articles = Array.isArray(summary.rawPayload?.news?.articles) ? summary.rawPayload.news.articles : [];
      const article = articles.find((item: any) =>
        String(item?.id ?? item?.uid ?? item?.links?.web?.href ?? '') === articleId,
      );
      if (article) return {
        ...article, fixtureId: summary.fixtureId, espnEventId: summary.espnEventId,
        competitionId: summary.competitionId, collectedAt: summary.lastCollectedAt,
      };
    }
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


