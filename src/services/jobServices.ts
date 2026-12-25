import { Status } from "../generated/prisma/enums.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import crypto from 'crypto'
import { context } from "../lib/loggerContext.js";
import { sleep } from "../lib/sleep.js";
import type { CreateJobInput, ProcessingJob } from "../types/job.js";
import { Heartbeat } from "./heartbeat.js";
import { currentWorkStatus } from "../lib/shutdown.js";


export class JobServices {
    constructor(private readonly db: PrismaClient) {}

    createJob = async(data: CreateJobInput) => {
        return await context.run({ action: 'CREATE' }, async() => {
            const newJob = await this.db.job.create({ data })
            console.log(`[CREATE][${process.env.INSTANCE_NAME}] id=${newJob.id}`)
            return newJob
        })
    }

    scanExpiredJob = async() => {
        return await context.run({ action: 'SCAN' }, async() => {
            const claimedJob =  await this.db.$transaction(async (tx) => {
                // claim pending job and prevent multiple instances from claiming same job
                const expiredJob = await tx.$queryRaw<ProcessingJob[]>`
                    SELECT "id", "status", "retry_count", "version" FROM "Job" 
                    WHERE "run_at" < (NOW() AT TIME ZONE 'UTC')
                    AND "retry_count" < 3
                    AND "status" = 'PENDING'
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                `
              
                if(expiredJob[0] === undefined) return null
                
                const store = context.getStore()
                const job = expiredJob[0]
                if(store) {
                    store.action = 'CLAIM'
                }

                // change the claimed jobs to PROCESSING
                const newVersionJob: ProcessingJob = await tx.job.update({
                    where: {
                        id: job.id
                    },
                    data: {
                        status: Status.PROCESSING,
                        version: job.version + 1
                    },
                    select: {
                        id: true,
                        retry_count: true,
                        status: true,
                        version: true
                    }
                })

                return newVersionJob
            })
            
            if(claimedJob !== null) {
                console.log(`[CLAIM][${process.env.INSTANCE_NAME}] id=${claimedJob.id} version=${claimedJob.version} status=PENDING->PROCESSING`)
            }
            
            return claimedJob
        })
    }

    recoverStuckJobs = async() => {
        while(!currentWorkStatus.isShuttingDown) {
            try {
                currentWorkStatus.count ++
                await this.recoverStuckJobsOnce()
            } catch (error) {
                console.log(`Recover stuck job failed, error: ${error}`)
            } finally {
                await sleep(5000)
                currentWorkStatus.count --
                if(currentWorkStatus.count === 0 && currentWorkStatus.resolveIdle !== null) {
                    currentWorkStatus.resolveIdle()
                }
            }
        }
    }

    recoverStuckJobsOnce = async() => {
        return await context.run({ action: 'RECOVER' }, async() => {
            // claim stuck jobs and recover them to pending
            // or fail if retry_count >= 3
            // and prevent multiple instances from claiming same job
            const recoveredJobs: ProcessingJob[] = await this.db.$queryRaw`
                WITH "stuck_jobs" AS (
                    SELECT "id" FROM "Job"
                    WHERE "updated_at" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 seconds'
                    AND "status" = 'PROCESSING'
                    FOR UPDATE SKIP LOCKED
                    LIMIT 20
                )
                UPDATE "Job"
                SET 
                    "status" = CASE
                        WHEN "retry_count" + 1 >= 3 THEN 'FAILED'
                        ELSE 'PENDING'
                    END::"Status",
                    "retry_count" = "retry_count" + 1
                WHERE "id" IN (
                    SELECT "id" FROM "stuck_jobs"
                )
                RETURNING "id", "status", "retry_count", "version"
            `

            if(recoveredJobs.length > 0) {
                for(const job of recoveredJobs) {
                    console.log(`[RECOVER][${process.env.INSTANCE_NAME}] id=${job.id} status=PROCESSING->${job.status}`)
                }
            }

            return recoveredJobs.length
        })
    }

    executeJob = async() => {
        const waitTime = crypto.randomInt(5000, 40000)
        await sleep(waitTime)
        // 50 percent chance of completion/failure
        const int = crypto.randomInt(100)
        let isCompleted = false
        int < 50 ? isCompleted = true : isCompleted = false
        
        return isCompleted
    }

    processJob = async(job: ProcessingJob) => {
        const heartbeat = new Heartbeat(job, this.db)

        try {
            await heartbeat.start()

            if(heartbeat.isLost) {
                console.log(`JobId ${job.id} lease lost.`)
                return
            }

            const crashRate = crypto.randomInt(100)
            if(crashRate < 20) {
                console.log(`[CRASH_SIMULATION][${process.env.INSTANCE_NAME}] id=${job.id}`)
                heartbeat.stop()
                return
            }

            const isCompleted = await this.executeJob()
            if(heartbeat.isLost) {
                console.log(`JobId ${job.id} lease lost.`)
                return
            }

            const currentRetryCount = job.retry_count

            await context.run({ action: 'PROC' }, async() => {
                const finishedJob = await this.db.$transaction(async(tx) => {
                    const newObj = await tx.job.update({
                        where: {
                            id: job.id,
                            version: job.version,
                            status: Status.PROCESSING
                        },
                        data: {
                            retry_count: {
                                increment: isCompleted ? 0 : 1
                            },
                            status: isCompleted ? Status.COMPLETED : (currentRetryCount + 1 >= 3 ? Status.FAILED : Status.PENDING)
                        }
                    })

                    const store = context.getStore()
                    if(store) {
                        store.action = 'TRACE'
                    }

                    // create trace record of this attempt no matter success or fail
                    await tx.jobTrace.create({
                        data: {
                            jobId: job.id,
                            executedBy: process.env.INSTANCE_NAME || 'default-inst',
                            isSuccess: isCompleted
                        }
                    })

                    return newObj
                })

                console.log(`[PROC][${process.env.INSTANCE_NAME}] id=${job.id} ${isCompleted ? 'completed' : 'failed'} status=PROCESSING->${finishedJob.status}`)
            })
        } catch (error) {
            console.log(`JobId ${job.id} failed, error: ${error}`)
        } finally {
            heartbeat.stop()
        }
    }

    handleExpiredJob = async() => {
        while(!currentWorkStatus.isShuttingDown) {
            try {
                currentWorkStatus.count ++
                const expiredJob = await this.scanExpiredJob()

                // scan per 1 second if having pending jobs, 5 seconds else
                if(expiredJob !== null) {
                     await this.processJob(expiredJob)
                    await sleep(1000)
                } else {
                    await sleep(5000)
                }
            } catch (error) {
                console.log(`Handle job failed, error: ${error}`)
            } finally {
                currentWorkStatus.count --
                if(currentWorkStatus.count === 0 && currentWorkStatus.resolveIdle !== null) {
                    currentWorkStatus.resolveIdle()
                }
            }
        }  
    }
}