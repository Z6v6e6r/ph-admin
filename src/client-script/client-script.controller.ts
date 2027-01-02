import { Controller, Get, NotFoundException, Res } from '@nestjs/common';
import { Response } from 'express';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';

@Controller('client-script')
export class ClientScriptController {
  private giftCertificateAmountFont?: Promise<Buffer>;

  private resolveScriptFile(fileName: string): string {
    const candidates = [
      join(process.cwd(), 'client-sdk', fileName),
      join(process.cwd(), 'dist', 'client-sdk', fileName),
      join(process.cwd(), fileName)
    ];

    const found = candidates.find((path) => existsSync(path));
    if (found) {
      return found;
    }

    return candidates[0];
  }

  @Get('admin-panel.js')
  streamAdminPanel(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-admin-panel.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('pilot-roster.js')
  streamPilotRoster(@Res() response: Response): void {
    this.streamPilot('phab-pilot-roster.js', response);
  }

  @Get('pilot-desk.js')
  streamPilotDesk(@Res() response: Response): void {
    this.streamPilot('phab-pilot-desk.js', response);
  }

  @Get('pilot-reports.js')
  streamPilotReports(@Res() response: Response): void {
    this.streamPilot('phab-pilot-reports.js', response);
  }

  @Get('pilot-finance.js')
  streamPilotFinance(@Res() response: Response): void {
    this.streamPilot('phab-pilot-finance.js', response);
  }

  @Get('pilot-catalog.js')
  streamPilotCatalog(@Res() response: Response): void {
    this.streamPilot('phab-pilot-catalog.js', response);
  }

  private streamPilot(file: string, response: Response): void {
    const path = this.resolveScriptFile(file);
    if (!existsSync(path)) throw new NotFoundException();
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(path);
  }

  @Get('customers.js')
  streamCustomers(@Res() response: Response): void {
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(this.resolveScriptFile('phab-customers.js'));
  }

  @Get('scheduling-admin.js')
  streamSchedulingAdmin(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-scheduling-admin.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('community-results-templates.js')
  streamCommunityResultsTemplates(@Res() response: Response): void {
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(this.resolveScriptFile('phab-community-results-templates.js'));
  }

  @Get('community-results-assets.json')
  streamCommunityResultsAssets(@Res() response: Response): void {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(this.resolveScriptFile('community-results-assets.json'));
  }

  @Get('gift-certificates-admin.js')
  streamGiftCertificatesAdmin(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-gift-certificates-admin.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('gift-certificate-amount.woff2')
  async streamGiftCertificateAmountFont(@Res() response: Response): Promise<void> {
    const assetPack = this.resolveScriptFile('community-results-assets.json');
    const source = join(process.cwd(), 'assets', 'community-results-templates', 'fonts', 'InterDisplay-Medium.woff2');

    if (!existsSync(assetPack)) {
      response.setHeader('Content-Type', 'font/woff2');
      response.sendFile(source);
      return;
    }

    this.giftCertificateAmountFont ??= readFile(assetPack, 'utf8').then(contents => {
      const pack = JSON.parse(contents);
      const font = pack.resources?.['fonts/InterDisplay-Medium.woff2'];
      const prefix = 'data:font/woff2;base64,';
      if (typeof font !== 'string' || !font.startsWith(prefix)) {
        throw new Error('Certificate amount font missing from the asset pack');
      }
      return Buffer.from(font.slice(prefix.length), 'base64');
    });

    const font = await this.giftCertificateAmountFont;
    response.setHeader('Content-Type', 'font/woff2');
    response.send(font);
  }

  @Get('referral-links-admin.js')
  streamReferralLinksAdmin(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-referral-links-admin.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('qr-links-admin.js')
  streamQrLinksAdmin(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-qr-links-admin.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('training-restrictions-admin.js')
  streamTrainingRestrictionsAdmin(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-training-restrictions-admin.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('piter-broadcast-admin.js')
  streamPiterBroadcastAdmin(@Res() response: Response): void {
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(this.resolveScriptFile('phab-piter-broadcast-admin.js'));
  }

  @Get('admin-panel.download.js')
  downloadAdminPanel(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-admin-panel.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="phab-admin-panel.js"'
    );
    response.sendFile(filePath);
  }

  @Get('admin-panel-message.wav')
  streamAdminPanelMessageSound(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('admin-panel-message.wav');
    response.setHeader('Content-Type', 'audio/wav');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('messenger-widget.js')
  streamScript(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-client-messenger.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('messenger-widget.download.js')
  downloadScript(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-client-messenger.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="phab-client-messenger.js"'
    );
    response.sendFile(filePath);
  }

  @Get('messenger-push-sw.js')
  streamMessengerPushServiceWorker(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-messenger-push-sw.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader('Service-Worker-Allowed', '/');
    response.sendFile(filePath);
  }

  @Get('communities-showcase.js')
  streamCommunitiesShowcase(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-communities-showcase.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('communities-showcase.download.js')
  downloadCommunitiesShowcase(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-communities-showcase.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="phab-communities-showcase.js"'
    );
    response.sendFile(filePath);
  }

  @Get('tournaments-showcase.js')
  streamTournamentsShowcase(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-tournaments-showcase.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('tournaments-showcase.download.js')
  downloadTournamentsShowcase(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-tournaments-showcase.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="phab-tournaments-showcase.js"'
    );
    response.sendFile(filePath);
  }

  @Get('community-feed.js')
  streamCommunityFeed(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-community-feed.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.sendFile(filePath);
  }

  @Get('community-feed.download.js')
  downloadCommunityFeed(@Res() response: Response): void {
    const filePath = this.resolveScriptFile('phab-community-feed.js');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="phab-community-feed.js"'
    );
    response.sendFile(filePath);
  }
}
