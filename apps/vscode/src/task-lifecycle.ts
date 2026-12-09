/** Track only extension-launched tasks by their stable task-definition ID. */
export type TaskOutcome = 'running' | 'succeeded' | 'failed' | 'cancelled';
export class TaskLifecycle {
  private readonly active = new Map<string, string>();
  constructor(private readonly changed: (root: string, outcome: TaskOutcome) => void) {}
  start(taskId: string, root: string): void {
    this.active.set(taskId, root);
    this.changed(root, 'running');
  }
  end(taskId: string, exitCode: number | undefined): void {
    const root = this.active.get(taskId);
    if (root === undefined) return;
    this.active.delete(taskId);
    if ([...this.active.values()].includes(root)) { this.changed(root, 'running'); return; }
    this.changed(root, exitCode === undefined ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed');
  }
}
