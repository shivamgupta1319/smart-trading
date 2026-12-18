import { Controller, Post, Get, Body, Param, Query, HttpException } from '@nestjs/common';
import axios from 'axios';
import { engineErrorToHttp } from './engine-error';

@Controller('api/engine')
export class EngineController {
  private readonly engineUrl = process.env.ENGINE_URL || 'http://localhost:8000';

  // Pre-configured client that forwards the shared API key to the engine
  // (engine enforces it when API_KEY is set) and sets a sane default timeout.
  private readonly http = axios.create({
    baseURL: this.engineUrl,
    timeout: 60000,
    headers: process.env.API_KEY ? { 'x-api-key': process.env.API_KEY } : {},
  });

  constructor() {
    // Pass the engine's own answer on. Without this every engine refusal (for example
    // "need at least 5 trades") reached the browser as a 500 "Internal server error".
    this.http.interceptors.response.use(undefined, (err: unknown) => {
      const { status, message } = engineErrorToHttp(err);
      throw new HttpException(message, status);
    });
  }

  @Post('fetch-history')
  async fetchHistory(@Body() body: { symbol: string; timeframes?: string[] }) {
    const response = await this.http.post(`/api/engine/fetch-history`, body);
    return response.data;
  }

  @Post('run-backtest')
  async runBacktest(@Body() body: { symbol: string; strategy: string; timeframe: string }) {
    const response = await this.http.post(`/api/engine/run-backtest`, body);
    return response.data;
  }

  @Post('run-all-strategies')
  async runAllStrategies(@Body() body: { symbol: string }) {
    const response = await this.http.post(`/api/engine/run-all-strategies`, body);
    return response.data;
  }

  @Post('run-strategy-all-stocks')
  async runStrategyAllStocks(@Body() body: { strategy: string; timeframe?: string }) {
    const response = await this.http.post(`/api/engine/run-strategy-all-stocks`, body);
    return response.data;
  }

  @Post('run-walk-forward')
  async runWalkForward(
    @Body() body: { symbol: string; strategy: string; timeframe: string; folds?: number },
  ) {
    const response = await this.http.post(`/api/engine/run-walk-forward`, body);
    return response.data;
  }

  @Post('run-monte-carlo')
  async runMonteCarlo(
    @Body() body: { symbol: string; strategy: string; timeframe: string; iterations?: number },
  ) {
    const response = await this.http.post(`/api/engine/run-monte-carlo`, body);
    return response.data;
  }

  @Get('leaderboard')
  async leaderboard() {
    const response = await this.http.get(`/api/engine/leaderboard`);
    return response.data;
  }

  @Post('auto-select')
  async autoSelect(
    @Body()
    body: { strategies?: string[]; topN?: number; clearExisting?: boolean; dryRun?: boolean },
  ) {
    // Heavy (several minutes), so the engine only STARTS the run here and answers at
    // once. The public address cuts any request off after 120 seconds; the page polls
    // auto-select/status instead of waiting.
    const response = await this.http.post(`/api/engine/auto-select`, body);
    return response.data;
  }

  /** Where the current or last auto-select run stands (idle, running, done, failed). */
  @Get('auto-select/status')
  async autoSelectStatus() {
    const response = await this.http.get(`/api/engine/auto-select/status`);
    return response.data;
  }

  @Post('custom-backtest')
  async customBacktest(@Body() body: { symbol: string; spec: any; timeframe?: string }) {
    const response = await this.http.post(`/api/engine/custom-backtest`, body);
    return response.data;
  }

  @Get('strategies')
  async getStrategies() {
    const response = await this.http.get(`/api/engine/strategies`);
    return response.data;
  }

  /** The latest stored luck check: is any strategy's backtest more than chance? */
  @Get('luck-check')
  async luckCheck() {
    const response = await this.http.get(`/api/engine/luck-check`);
    return response.data;
  }

  /** The market-condition rule table: which strategy is switched on in which regime. */
  @Get('switch-rules')
  async switchRules() {
    const response = await this.http.get(`/api/engine/switch-rules`);
    return response.data;
  }

  /** Where each strategy works: across most stocks, on particular stocks, or nowhere. */
  @Get('strategy-map')
  async strategyMap() {
    const response = await this.http.get(`/api/engine/strategy-map`);
    return response.data;
  }

  /** Recompute the luck check on stored candles. About a minute, so a long timeout. */
  @Post('luck-check/run')
  async runLuckCheck() {
    const response = await this.http.post(`/api/engine/luck-check/run`, {}, { timeout: 600000 });
    return response.data;
  }

  /** Whether the exchange is in session now, holidays included. */
  @Get('market-status')
  async marketStatus() {
    const response = await this.http.get(`/api/engine/market-status`);
    return response.data;
  }

  /** What simply holding NIFTY 50 returned since a date (for the Portfolio comparison). */
  @Get('benchmark')
  async benchmark(@Query('since') since?: string) {
    const response = await this.http.get(`/api/engine/benchmark`, { params: { since } });
    return response.data;
  }

  @Get('regime')
  async marketRegime() {
    const response = await this.http.get(`/api/engine/regime`);
    return response.data;
  }

  @Get('regime/:symbol')
  async stockRegime(@Param('symbol') symbol: string) {
    const response = await this.http.get(`/api/engine/regime/${encodeURIComponent(symbol)}`);
    return response.data;
  }

  @Get('broker/status')
  async brokerStatus() {
    const response = await this.http.get(`/api/engine/broker/status`);
    return response.data;
  }

  @Get('broker/probe/:symbol')
  async brokerProbe(@Param('symbol') symbol: string) {
    const response = await this.http.get(`/api/engine/broker/probe/${encodeURIComponent(symbol)}`);
    return response.data;
  }

  @Post('broker/dhan/token')
  async setDhanToken(@Body() body: { token: string }) {
    const response = await this.http.post(`/api/engine/broker/dhan/token`, body);
    return response.data;
  }

  @Post('live-prices')
  async getLivePrices(@Body() body: { symbols: string[] }) {
    const response = await this.http.post(`/api/engine/live-prices`, body);
    return response.data;
  }

  @Get('indexes')
  async getIndexes() {
    const response = await this.http.get(`/api/engine/indexes`);
    return response.data;
  }

  @Get('analysis/dashboard')
  async getDashboardAnalysis() {
    const response = await this.http.get(`/api/engine/analysis/dashboard`);
    return response.data;
  }

  @Get('analysis/news')
  async getMarketNews() {
    const response = await this.http.get(`/api/engine/analysis/news`);
    return response.data;
  }

  @Get('analysis/stock/:symbol')
  async getStockAnalysis(@Param('symbol') symbol: string) {
    const response = await this.http.get(`/api/engine/analysis/stock/${encodeURIComponent(symbol)}`);
    return response.data;
  }

  @Get('analysis/sectors')
  async getSectorsAnalysis() {
    const response = await this.http.get(`/api/engine/analysis/sectors`);
    return response.data;
  }

  @Post('analysis/sectors/analyze-list')
  async analyzeSectorList(@Body() body: any) {
    const response = await this.http.post(`/api/engine/analysis/sectors/analyze-list`, body);
    return response.data;
  }

  @Get('analysis/stock/:symbol/indicators')
  async getStockIndicators(@Param('symbol') symbol: string, @Query('timeframe') timeframe: string) {
    const response = await this.http.get(
      `/api/engine/analysis/stock/${encodeURIComponent(symbol)}/indicators`,
      { params: { timeframe: timeframe || '1d' } },
    );
    return response.data;
  }

  @Get('chart-data/:symbol')
  async getChartData(@Param('symbol') symbol: string, @Query('timeframe') timeframe: string) {
    const response = await this.http.get(`/api/engine/chart-data/${encodeURIComponent(symbol)}`, {
      params: { timeframe: timeframe || '1d' },
      timeout: 30000,
    });
    return response.data;
  }
}
