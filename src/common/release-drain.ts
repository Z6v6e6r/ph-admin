import { CallHandler, ExecutionContext, NestInterceptor, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { Request, RequestHandler } from 'express';
import { defer, from, lastValueFrom, Observable } from 'rxjs';

type DrainPhase = 'starting' | 'standby' | 'open' | 'draining' | 'sealed';

interface Admission {
  handlerRunning: boolean;
  responseClosed: boolean;
}

export class ReleaseDrain implements NestInterceptor {
  private readonly generation = randomUUID();
  private revision = 0;
  private phase: DrainPhase = 'starting';
  private active = 0;

  private readonly admissions = new WeakMap<Request, Admission>();

  readonly admit: RequestHandler = (request, response, next) => {
    if (this.phase !== 'open') {
      response.setHeader('Connection', 'close');
      response.setHeader('Cache-Control', 'no-store');
      response.status(503).json({ statusCode: 503, code: 'RELEASE_DRAINING' });
      return;
    }
    const admission: Admission = { handlerRunning: false, responseClosed: false };
    this.admissions.set(request, admission);
    this.active += 1;

    const close = (): void => {
      admission.responseClosed = true;
      if (!admission.handlerRunning) this.retire(request);
    };
    response.once('finish', close);
    response.once('close', close);
    next();
  };

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const request = context.switchToHttp().getRequest<Request>();
    return defer(() => {
      const admission = this.admissions.get(request);
      if (!admission || admission.responseClosed || admission.handlerRunning) {
        throw new ServiceUnavailableException({ statusCode: 503, code: 'RELEASE_DRAINING' });
      }
      admission.handlerRunning = true;
      // Own the handler subscription so an observer disconnect cannot retire it.
      return from(this.settle(request, admission, next));
    });
  }

  private async settle(request: Request, admission: Admission, next: CallHandler): Promise<unknown> {
    try {
      return await lastValueFrom(next.handle());
    } finally {
      admission.handlerRunning = false;
      if (admission.responseClosed) this.retire(request);
    }
  }

  private retire(request: Request): void {
    if (this.admissions.delete(request)) this.active -= 1;
  }

  ready(): void {
    if (this.phase !== 'starting') {
      throw new Error('RELEASE_DRAIN_ALREADY_STARTED');
    }
    this.phase = 'standby';
    this.revision += 1;
  }

  async listen(directory: string): Promise<{ server: Server; path: string }> {
    if (!isAbsolute(directory) || normalize(directory) !== directory) {
      throw new Error('RELEASE_DRAIN_DIRECTORY_MUST_BE_ABSOLUTE');
    }
    const uid = process.getuid?.();
    const target = await lstat(directory);
    if (!target.isDirectory() || (target.mode & 0o777) !== 0o700 ||
        target.uid !== uid || await realpath(directory) !== directory) {
      throw new Error('RELEASE_DRAIN_SOCKET_DIRECTORY_NOT_PRIVATE');
    }
    // An untrusted writable ancestor could replace the verified directory before bind.
    for (let ancestor = dirname(directory); ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) {
      const parent = await lstat(ancestor);
      if (!parent.isDirectory() || (parent.uid !== 0 && parent.uid !== uid) ||
          ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
        throw new Error('RELEASE_DRAIN_SOCKET_ANCESTOR_NOT_TRUSTED');
      }
    }
    const path = join(directory, `cup-${process.pid}-${this.generation}.sock`);
    if (Buffer.byteLength(path) > 103) throw new Error('RELEASE_DRAIN_SOCKET_PATH_TOO_LONG');
    const server = createServer((request, response) => this.control(request, response));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return { server, path };
  }

  private control(request: IncomingMessage, response: ServerResponse): void {
    let status: number;
    if (request.method === 'GET' && request.url === '/status') {
      status = 200;
    } else if (request.method === 'POST' && ['/open', '/drain', '/resume', '/seal'].includes(request.url ?? '')) {
      if (request.headers['transfer-encoding'] ||
          (request.headers['content-length'] && request.headers['content-length'] !== '0')) {
        status = 400;
      } else {
        status = request.headers['if-match'] === this.version() ? this.transition(request.url) : 412;
      }
    } else {
      status = 404;
    }
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Connection: 'close',
      ETag: this.version()
    });
    response.end(JSON.stringify({
      generation: this.generation,
      pid: process.pid,
      phase: this.phase,
      active: this.active
    }));
  }

  private transition(path: string | undefined): number {
    if (path === '/open' && this.phase === 'standby') {
      this.phase = 'open';
    } else if (path === '/drain' && this.phase === 'open') {
      this.phase = 'draining';
    } else if (path === '/resume' && this.phase === 'draining') {
      this.phase = 'open';
    } else if (path === '/seal' && this.phase === 'draining' && this.active === 0) {
      this.phase = 'sealed';
    } else {
      return 409;
    }
    this.revision += 1;
    return 200;
  }

  private version(): string {
    return `"${this.generation}:${this.revision}"`;
  }
}
