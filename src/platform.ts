/** The platform's services a step uses, under their own names: the platform exports each as a namespace. */
import { AgentRunner as AgentRunnerModule, FileStore as FileStoreModule, Tasks as TasksModule } from "@jive-sh/workflow-platform";

export const AgentRunner = AgentRunnerModule.AgentRunner;
export type AgentRunner = AgentRunnerModule.AgentRunner;
export const FileStore = FileStoreModule.FileStore;
export type FileStore = FileStoreModule.FileStore;
export const Tasks = TasksModule.Tasks;
export type Tasks = TasksModule.Tasks;
