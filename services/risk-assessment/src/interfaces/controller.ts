import { Controller, Post, Get, Req, Body, Inject } from '@nestjs/common';
import { z } from 'zod';
import type { Request } from 'express';
import { technical } from '@vsafe/platform';
import { RiskService } from '../application/risk-service';
import { ExplainService } from '../application/explain-service';
import { AssistantSchema } from '@vsafe/contracts';
@Controller('internal/v1/risk-assessments')
export class RiskController {
  constructor(
    @Inject(RiskService) private readonly service: RiskService,
    @Inject(ExplainService) private readonly explain: ExplainService,
  ) {}
  @Get('model') model(@Req() req: Request) {
    technical(req, ['route-planning']);
    return this.explain.card();
  }
  @Post('assistant') assistant(@Req() req: Request, @Body() body: unknown) {
    technical(req, ['route-planning']);
    const b = z
      .object({
        ...AssistantSchema.shape,
        context: z.object({
          distance: z.number().nonnegative(),
          duration: z.number().nonnegative(),
          demo: z.boolean(),
          risk: z.object({
            level: z.enum(['LOW', 'MEDIUM', 'HIGH', 'UNKNOWN']),
            cause: z.string().nullable(),
            historical: z
              .object({
                status: z.enum(['AVAILABLE', 'OUTSIDE_COVERAGE', 'MODEL_UNAVAILABLE']),
                index: z.number().nullable(),
                band: z.enum(['LOWER', 'TYPICAL', 'HIGHER']).nullable(),
                coverage: z.number(),
                sampleCount: z.number(),
                modelVersion: z.string(),
                snapshotAt: z.string().nullable(),
                sourceUrl: z.string(),
                period: z.object({ from: z.string(), to: z.string() }).nullable(),
                scope: z.literal('HISTORICAL_MUNICIPAL_ACTIVITY'),
              })
              .optional(),
          }),
        }),
      })
      .strict()
      .parse(body);
    return this.explain.explain(b.context, b.question, b.locale);
  }
  @Post() assess(@Req() req: Request, @Body() body: unknown) {
    technical(req, ['route-planning']);
    const b = z
      .object({
        routes: z
          .array(
            z.object({
              id: z.uuid(),
              geometry: z.object({
                type: z.literal('LineString'),
                coordinates: z
                  .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
                  .min(2)
                  .max(10000),
              }),
            }),
          )
          .min(1)
          .max(3),
      })
      .parse(body);
    return this.service.assess(b.routes);
  }
}
