import type { AppConfig } from './config.js';
import type { RadarDatabase } from './db.js';
import { runScan, type ScanOptions } from './scanner.js';

/** Interval scheduler with overlap protection; suitable for 24/7 free VMs. */
export class ScanScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: RadarDatabase,
    private readonly hooks: Partial<ScanOptions> = {}
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.tick();
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    const ms = this.config.scanIntervalMinutes * 60_000;
    this.timer = setTimeout(() => void this.tick().finally(() => this.scheduleNext()), ms);
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const report = await runScan(this.config, this.db, { ...this.hooks });
      console.log(
        `[scan] ${report.summary.startedAt} raw=${report.summary.rawFetched} ` +
          `matched=${report.summary.matched} new=${report.summary.newAds} ` +
          `sent=${report.summary.sent} sendFailures=${report.summary.sendFailures} ` +
          `sourceFailures=${report.summary.sourceFailures}` +
          (report.baseline ? ' (قاعدة أولية بدون إرسال جماعي)' : '')
      );
      if (report.errors.length) {
        for (const error of report.errors.slice(0, 8)) console.warn(`  ! ${error}`);
        if (report.errors.length > 8) console.warn(`  ... و${report.errors.length - 8} أخطاء أخرى`);
      }
    } catch (error) {
      console.error('[scan] خطأ غير متوقع في دورة الفحص:', error instanceof Error ? error.message : error);
    } finally {
      this.running = false;
    }
  }
}
