import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { GetUser } from '../../common/decorators/get-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BonusesService } from '../bonuses.service';
import { MyBonusesQueryDto } from '../dto/my-bonuses-query.dto';

@Controller('bonuses')
@UseGuards(JwtAuthGuard)
export class BonusesController {
  constructor(private readonly bonusesService: BonusesService) {}

  @Get('my')
  getMyBonuses(
    @GetUser() user: { _id: string },
    @Query() query: MyBonusesQueryDto,
  ) {
    return this.bonusesService.getMyBonuses(
      user._id,
      query.page,
      query.limit,
    );
  }
}
