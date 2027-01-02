import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { WeekmapService } from './weekmap.service';

@Controller('weekmap')
export class WeekmapController {
  constructor(private readonly weekmapService: WeekmapService) {}

  @Post('boards')
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  createBoard(@Body() body: unknown) {
    return this.weekmapService.createBoard(body);
  }

  @Get('boards/:key')
  getBoard(
    @Param('key') key: string,
    @Query('year') year?: string,
    @Headers('x-board-pin') pinHeader?: string
  ) {
    return this.weekmapService.getBoard(key, year, pinHeader);
  }

  @Patch('boards/:key')
  updateBoard(
    @Param('key') key: string,
    @Body() body: unknown,
    @Headers('x-board-pin') pinHeader?: string
  ) {
    return this.weekmapService.updateBoard(key, body, pinHeader);
  }

  @Post('boards/:key/verify-pin')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  verifyBoardPin(
    @Param('key') key: string,
    @Body() body: unknown,
    @Headers('x-board-pin') pinHeader?: string
  ) {
    return this.weekmapService.verifyBoardPin(key, body, pinHeader);
  }

  @Put('boards/:key/entries')
  upsertEntry(
    @Param('key') key: string,
    @Body() body: unknown,
    @Headers('x-board-pin') pinHeader?: string
  ) {
    return this.weekmapService.upsertEntry(key, body, pinHeader);
  }

  @Delete('boards/:key/entries/:entryId')
  deleteEntry(
    @Param('key') key: string,
    @Param('entryId') entryId: string,
    @Headers('x-board-pin') pinHeader?: string
  ) {
    return this.weekmapService.deleteEntry(key, entryId, pinHeader);
  }
}
