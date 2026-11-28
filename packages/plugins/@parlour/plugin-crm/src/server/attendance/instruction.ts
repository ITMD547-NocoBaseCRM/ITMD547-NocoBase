import { Instruction, JOB_STATUS } from '@nocobase/plugin-workflow';
import type { AttendanceService } from './service';

export const ATTENDANCE_SCAN_INSTRUCTION = 'attendance-scan';

/**
 * Workflow node "Check missed attendance": flags missed clock-ins, absences and missed clock-outs and notifies
 * once per flag. Used by the schedule workflow "Attendance: check missed clock-ins and clock-outs" (every 15 min).
 */
export class AttendanceScanInstruction extends Instruction {
  constructor(workflow: any, private readonly service: () => AttendanceService) {
    super(workflow);
  }

  async run(node: any, _input: any, processor: any) {
    try {
      const result = await this.service().scan();
      processor.logger?.info?.(`attendance check (#${node.id}): ${JSON.stringify(result)}`);
      return { status: JOB_STATUS.RESOLVED, result };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
      processor.logger?.warn?.(`attendance check (#${node.id}) error: ${message}`);
      return { status: JOB_STATUS.ERROR, result: { status: 'error', message } };
    }
  }
}
