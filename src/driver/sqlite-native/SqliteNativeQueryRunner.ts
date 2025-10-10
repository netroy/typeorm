import { QueryRunnerAlreadyReleasedError } from "../../error/QueryRunnerAlreadyReleasedError"
import { QueryFailedError } from "../../error/QueryFailedError"
import { AbstractSqliteQueryRunner } from "../sqlite-abstract/AbstractSqliteQueryRunner"
import { SqliteNativeDriver } from "./SqliteNativeDriver"
import { Broadcaster } from "../../subscriber/Broadcaster"
import { ConnectionIsNotSetError } from "../../error/ConnectionIsNotSetError"
import { QueryResult } from "../../query-runner/QueryResult"
import { BroadcasterResult } from "../../subscriber/BroadcasterResult"

/**
 * Runs queries on a single sqlite-native database connection.
 *
 * Does not support compose primary keys with autoincrement field.
 * todo: need to throw exception for this case.
 */
export class SqliteNativeQueryRunner extends AbstractSqliteQueryRunner {
    /**
     * Database driver used by connection.
     */
    driver: SqliteNativeDriver

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor(driver: SqliteNativeDriver) {
        super()
        this.driver = driver
        this.connection = driver.connection
        this.broadcaster = new Broadcaster(this)
    }

    /**
     * Called before migrations are run.
     */
    async beforeMigration(): Promise<void> {
        await this.query(`PRAGMA foreign_keys = OFF`)
    }

    /**
     * Called after migrations are run.
     */
    async afterMigration(): Promise<void> {
        await this.query(`PRAGMA foreign_keys = ON`)
    }

    /**
     * Executes a given SQL query.
     */
    query(
        query: string,
        parameters?: any[],
        useStructuredResult = false,
    ): Promise<any> {
        if (this.isReleased) throw new QueryRunnerAlreadyReleasedError()

        const connection = this.driver.connection
        const maxQueryExecutionTime = this.driver.options.maxQueryExecutionTime
        const broadcasterResult = new BroadcasterResult()
        const broadcaster = this.broadcaster

        broadcaster.broadcastBeforeQueryEvent(
            broadcasterResult,
            query,
            parameters,
        )

        if (!connection.isInitialized) {
            throw new ConnectionIsNotSetError("sqlite-native")
        }

        return new Promise<any>((ok, fail) => {
            try {
                const databaseConnection = this.driver.databaseConnection as any
                this.driver.connection.logger.logQuery(query, parameters, this)
                const queryStartTime = +new Date()
                const isInsertQuery = query.startsWith("INSERT ")
                const isDeleteQuery = query.startsWith("DELETE ")
                const isUpdateQuery = query.startsWith("UPDATE ")

                // Execute the query synchronously
                let result: any
                let changes: number = 0
                let lastInsertRowid: number | bigint = 0

                if (isInsertQuery || isDeleteQuery || isUpdateQuery) {
                    // For INSERT, UPDATE, DELETE queries
                    if (parameters && parameters.length > 0) {
                        const stmt = databaseConnection.prepare(query)
                        result = stmt.run(...parameters)
                        changes = Number(result.changes)
                        lastInsertRowid = result.lastInsertRowid
                    } else {
                        databaseConnection.exec(query)
                        // For exec, we need to get changes and lastInsertRowid differently
                        const changesStmt = databaseConnection.prepare("SELECT changes() as changes, last_insert_rowid() as lastInsertRowid")
                        const changesResult = changesStmt.get() as { changes: number | bigint, lastInsertRowid: number | bigint }
                        changes = Number(changesResult.changes)
                        lastInsertRowid = changesResult.lastInsertRowid
                    }
                } else {
                    // For SELECT queries
                    if (parameters && parameters.length > 0) {
                        const stmt = databaseConnection.prepare(query)
                        result = stmt.all(...parameters)
                    } else {
                        const stmt = databaseConnection.prepare(query)
                        result = stmt.all()
                    }
                }

                // log slow queries if maxQueryExecution time is set
                const queryEndTime = +new Date()
                const queryExecutionTime = queryEndTime - queryStartTime
                if (
                    maxQueryExecutionTime &&
                    queryExecutionTime > maxQueryExecutionTime
                )
                    connection.logger.logQuerySlow(
                        queryExecutionTime,
                        query,
                        parameters,
                        this,
                    )

                broadcaster.broadcastAfterQueryEvent(
                    broadcasterResult,
                    query,
                    parameters,
                    true,
                    queryExecutionTime,
                    result,
                    undefined,
                )

                const queryResult = new QueryResult()

                if (isInsertQuery) {
                    queryResult.raw = lastInsertRowid
                    queryResult.affected = changes
                } else if (isDeleteQuery || isUpdateQuery) {
                    queryResult.raw = changes
                    queryResult.affected = changes
                } else {
                    queryResult.raw = result
                    queryResult.records = Array.isArray(result) ? result : []
                }

                if (useStructuredResult) {
                    ok(queryResult)
                } else {
                    ok(queryResult.raw)
                }
            } catch (err) {
                connection.logger.logQueryError(
                    err,
                    query,
                    parameters,
                    this,
                )
                broadcaster.broadcastAfterQueryEvent(
                    broadcasterResult,
                    query,
                    parameters,
                    false,
                    undefined,
                    undefined,
                    err,
                )

                fail(
                    new QueryFailedError(query, parameters, err),
                )
            } finally {
                broadcasterResult.wait()
            }
        })
    }
}
