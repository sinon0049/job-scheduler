import test, { after, before, beforeEach, describe } from "node:test"
import assert from "node:assert/strict"
import crypto from "crypto"
import { prisma } from "../src/lib/prisma.js"
import { JobServices } from "../src/services/jobServices.js"
import { Heartbeat } from "../src/services/heartbeat.js"
import { Status } from "../src/generated/prisma/enums.js"
import type { ProcessingJob } from "../src/types/job.js"

describe("Heartbeat and job version", () => {
    before(async () => {
        await prisma.$connect()
    })

    beforeEach(async () => {
        await prisma.$executeRawUnsafe(`TRUNCATE TABLE "Job", "JobTrace" RESTART IDENTITY CASCADE`)
    })

    after(async () => {
        await prisma.$executeRawUnsafe(`TRUNCATE TABLE "Job", "JobTrace" RESTART IDENTITY CASCADE`)
        await prisma.$disconnect()
    })

    test("new jobs start at version 0 and claiming increments it once", async () => {
        const createdJob = await prisma.job.create({
            data: { run_at: new Date(Date.now() - 60_000) }
        })

        assert.equal(createdJob.version, 0)

        const services = new JobServices(prisma)
        const claimedJob = await services.scanExpiredJob()
        const storedJob = await prisma.job.findUniqueOrThrow({ where: { id: createdJob.id } })

        assert.ok(claimedJob)
        assert.equal(claimedJob.version, 1)
        assert.equal(storedJob.version, 1)
        assert.equal(storedJob.status, Status.PROCESSING)
    })

    test("parallel claims give one worker the job and increment version once", async () => {
        const createdJob = await prisma.job.create({
            data: { run_at: new Date(Date.now() - 60_000) }
        })
        const services = new JobServices(prisma)

        const claimResults = await Promise.all(
            Array.from({ length: 10 }, () => services.scanExpiredJob())
        )
        const successfulClaims = claimResults.filter((job) => job !== null)
        const storedJob = await prisma.job.findUniqueOrThrow({ where: { id: createdJob.id } })

        assert.equal(successfulClaims.length, 1)
        assert.equal(successfulClaims[0]?.version, 1)
        assert.equal(storedJob.version, 1)
    })

    test("heartbeat refreshes only its matching processing version", async () => {
        const oldUpdatedAt = new Date(Date.now() - 60_000)
        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 3,
                updated_at: oldUpdatedAt
            }
        })
        const claimedJob: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version
        }
        const heartbeat = new Heartbeat(claimedJob, prisma)

        try {
            await heartbeat.start()

            const refreshedJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
            assert.equal(heartbeat.isLost, false)
            assert.ok(refreshedJob.updated_at > oldUpdatedAt)
            assert.equal(refreshedJob.version, 3)
        } finally {
            heartbeat.stop()
        }
    })

    test("heartbeat marks an outdated claim as lost and does not schedule another tick", async () => {
        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 4
            }
        })
        const staleClaim: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version - 1
        }
        const heartbeat = new Heartbeat(staleClaim, prisma)

        await heartbeat.start()

        assert.equal(heartbeat.isLost, true)
        assert.equal(heartbeat.isStopped, true)
        assert.equal(heartbeat.timer, null)
        heartbeat.stop()
    })

    test("processJob skips execution when the initial heartbeat says the claim is lost", async () => {
        const storedJob = await prisma.job.create({
            data: { run_at: new Date(), status: Status.PENDING, version: 2 }
        })
        const staleClaim: ProcessingJob = {
            id: storedJob.id,
            status: Status.PROCESSING,
            retry_count: storedJob.retry_count,
            version: 1
        }
        const services = new JobServices(prisma)
        let executionCount = 0
        services.executeJob = async () => {
            executionCount += 1
            return true
        }

        await services.processJob(staleClaim)

        const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
        const traceCount = await prisma.jobTrace.count({ where: { jobId: storedJob.id } })

        assert.equal(executionCount, 0)
        assert.equal(finalJob.status, Status.PENDING)
        assert.equal(finalJob.version, 2)
        assert.equal(traceCount, 0)
    })

    test("processJob does not commit after the job is recovered during execution", async () => {
        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 5
            }
        })
        const claimedJob: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version
        }
        const services = new JobServices(prisma)
        services.executeJob = async () => {
            // Simulate recovery before the worker attempts its final conditional update.
            await prisma.job.update({
                where: { id: storedJob.id },
                data: { status: Status.PENDING, retry_count: { increment: 1 } }
            })
            return true
        }

        await services.processJob(claimedJob)

        const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
        const traceCount = await prisma.jobTrace.count({ where: { jobId: storedJob.id } })

        assert.equal(finalJob.status, Status.PENDING)
        assert.equal(finalJob.retry_count, 1)
        assert.equal(finalJob.version, 5)
        assert.equal(traceCount, 0)
    })

    test("processJob records a trace when it still owns the claim", async () => {
        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 7
            }
        })
        const claimedJob: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version
        }
        const services = new JobServices(prisma)
        services.executeJob = async () => true

        await services.processJob(claimedJob)

        const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
        const traces = await prisma.jobTrace.findMany({ where: { jobId: storedJob.id } })

        assert.equal(finalJob.status, Status.COMPLETED)
        assert.equal(finalJob.version, 7)
        assert.equal(traces.length, 1)
        assert.equal(traces[0]?.isSuccess, true)
    })

    test("executeJob waits for its randomized delay before returning", async (t) => {
        const randomCalls: number[][] = []
        t.mock.method(crypto, "randomInt", (min: number, max?: number) => {
            randomCalls.push(max === undefined ? [min] : [min, max])
            return max === undefined ? 0 : min
        })
        t.mock.timers.enable({ apis: ["setTimeout"] })

        const services = new JobServices(prisma)
        let settled = false
        const resultPromise = services.executeJob().then((result) => {
            settled = true
            return result
        })

        t.mock.timers.tick(4_999)
        assert.equal(settled, false)

        t.mock.timers.tick(1)
        assert.equal(await resultPromise, true)
        assert.deepEqual(randomCalls, [[5_000, 40_000], [100]])
    })

    test("processJob leaves the job processing when the simulated crash threshold is hit", async (t) => {
        t.mock.method(crypto, "randomInt", () => 19)

        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 8
            }
        })
        const claimedJob: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version
        }
        const services = new JobServices(prisma)
        let executionCount = 0
        services.executeJob = async () => {
            executionCount += 1
            return true
        }

        await services.processJob(claimedJob)

        const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
        const traceCount = await prisma.jobTrace.count({ where: { jobId: storedJob.id } })

        assert.equal(executionCount, 0)
        assert.equal(finalJob.status, Status.PROCESSING)
        assert.equal(finalJob.retry_count, 0)
        assert.equal(finalJob.version, 8)
        assert.equal(traceCount, 0)
    })

    test("processJob continues when crash random value reaches the threshold", async (t) => {
        t.mock.method(crypto, "randomInt", () => 20)

        const storedJob = await prisma.job.create({
            data: {
                run_at: new Date(),
                status: Status.PROCESSING,
                version: 9
            }
        })
        const claimedJob: ProcessingJob = {
            id: storedJob.id,
            status: storedJob.status,
            retry_count: storedJob.retry_count,
            version: storedJob.version
        }
        const services = new JobServices(prisma)
        let executionCount = 0
        services.executeJob = async () => {
            executionCount += 1
            return true
        }

        await services.processJob(claimedJob)

        const finalJob = await prisma.job.findUniqueOrThrow({ where: { id: storedJob.id } })
        const traceCount = await prisma.jobTrace.count({ where: { jobId: storedJob.id } })

        assert.equal(executionCount, 1)
        assert.equal(finalJob.status, Status.COMPLETED)
        assert.equal(finalJob.version, 9)
        assert.equal(traceCount, 1)
    })
})
