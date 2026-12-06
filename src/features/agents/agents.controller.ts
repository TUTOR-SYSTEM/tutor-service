import { Controller } from '@nestjs/common';
import { AgentsService } from './agents.service';

@Controller()
export class AgentController {
  constructor(private readonly agentsService: AgentsService) {}

  // TEMP DISABLED (2026-12-06): paid Claude Agent SDK calls. Re-enable after rate limit + role check.
  //   // Each call starts a paid Claude Agent SDK session: staff only, not every authenticated role.
  //   @Post('run')
  //   @UseGuards(RolesGuard)
  //   @Roles('ADMIN', 'TUTOR')
  //   run(): Promise<SDKMessage[]> {
  //     return this.agentsService.run('1+1=?');
  //   }
}
