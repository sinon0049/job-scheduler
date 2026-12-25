import { Job as JobObj } from "../generated/prisma/client.ts";

export interface CreateJobInput extends Pick<JobObj, 'run_at'> {}
export interface ProcessingJob extends Pick<JobObj, 'id' | 'status' | 'retry_count' | 'version'> {}