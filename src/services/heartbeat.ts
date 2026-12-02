import type { ProcessingJob } from "../types/job.js"
import { Status } from "../generated/prisma/enums.js"
import type { PrismaClient } from "../generated/prisma/client.js"

export class Heartbeat {
    isStopped: boolean
    job: ProcessingJob
    timer: NodeJS.Timeout | null
    db: PrismaClient
    isLost: boolean

    constructor(job: ProcessingJob, db: PrismaClient) {
        this.isStopped = false
        this.job = job
        this.timer = null
        this.db = db
        this.isLost = false
    }

    async start() {
        try {
            const { job, db } = this
            const { id } = job
            
            const count = await db.job.updateMany({
                where: {
                    id,
                    status: Status.PROCESSING,
                    version: job.version
                },
                data: {
                    updated_at: new Date()
                }
            })

            if(count.count === 0) {
                this.stop()
                this.isLost = true
                return
            }

            console.log(`[HEARTBEAT][${process.env.INSTANCE_NAME}] id=${job.id}`)

            if(!this.isStopped) {
                this.scheduleNext()
            }
        } catch (error) {
           console.log(error)
           this.scheduleNext()
        }
    }

    stop() {
        this.isStopped = true
        if(this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
    }

    private scheduleNext() {
        if(!this.isStopped) {
            this.timer = setTimeout(() => this.start(), 10000)
        }
    }
}