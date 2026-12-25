import type { Server } from "node:http"
import { prisma } from "./prisma.js"

let shutDownPromise: Promise<void> | null = null 
export const currentWorkStatus = {
    count: 0,
    isShuttingDown: false,
    resolveIdle: null as (() => void) | null
}

function closeServer(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close((error) => {
            if(error) {
                reject(error)
            }
            else {
                console.log("HTTP server closed")
                resolve()
            }
        })
    })
}

function finishCurrentWork() {
    if(currentWorkStatus.count === 0) {
        console.log('All work finished')
        return Promise.resolve()
    }

    return new Promise<void>(resolve => {
        currentWorkStatus.resolveIdle = () => {
            console.log('All work finished')
            resolve()
        }
    })
}

export const shutdown = (server: Server) => {
    if(shutDownPromise) {
        return shutDownPromise
    }

    currentWorkStatus.isShuttingDown = true
    shutDownPromise = (async() => {
        await Promise.all([
            closeServer(server),
            finishCurrentWork()
        ])

        await prisma.$disconnect()
        console.log("Database disconnected")
    })()

    return shutDownPromise
}