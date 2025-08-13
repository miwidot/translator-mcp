import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import mysql from 'mysql2/promise';
import { z } from 'zod';
import dotenv from 'dotenv';
import winston from 'winston';

dotenv.config();

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.json(),
  transports: [
    new winston.transports.File({ filename: 'translation-audit.log' }),
    new winston.transports.Console({ format: winston.format.simple() })
  ]
});

const config = {
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'mcp_translator',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || '',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
    connectionLimit: 5,
    waitForConnections: true,
    queueLimit: 0
  },
  allowedTables: JSON.parse(process.env.ALLOWED_TABLES || '{}')
};

const pool = mysql.createPool(config.db);

const GetTranslationItemsSchema = z.object({
  table: z.string(),
  limit: z.number().min(1).max(100).default(10),
  offset: z.number().min(0).default(0),
  untranslatedOnly: z.boolean().default(true)
});

const UpdateTranslationSchema = z.object({
  table: z.string(),
  id: z.number(),
  translations: z.record(z.string())
});

const BulkUpdateSchema = z.object({
  table: z.string(),
  updates: z.array(z.object({
    id: z.number(),
    translations: z.record(z.string())
  }))
});

class TranslationMCPServer {
  private server: Server;
  private sessionId: string;

  constructor() {
    this.server = new Server(
      {
        name: 'translation-mcp-server',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );
    
    this.sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    this.setupHandlers();
  }

  private validateTableAccess(table: string): void {
    if (!config.allowedTables[table]) {
      throw new Error(`Access denied for table: ${table}`);
    }
  }

  private getTranslatableColumns(table: string): string[] {
    return config.allowedTables[table]?.translatableColumns || [];
  }

  private async auditLog(
    table: string,
    recordId: number,
    column: string,
    oldValue: string | null,
    newValue: string
  ): Promise<void> {
    const connection = await pool.getConnection();
    try {
      await connection.execute(
        `INSERT INTO translation_audit 
         (table_name, record_id, column_name, old_value, new_value, session_id, translated_by) 
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [table, recordId, column, oldValue, newValue, this.sessionId, 'ai']
      );
    } finally {
      connection.release();
    }
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'get_translation_items',
          description: 'Fetch items from database that need translation',
          inputSchema: {
            type: 'object',
            properties: {
              table: { type: 'string', description: 'Table name to fetch from' },
              limit: { type: 'number', description: 'Number of items to fetch (max 100)' },
              offset: { type: 'number', description: 'Offset for pagination' },
              untranslatedOnly: { type: 'boolean', description: 'Only fetch items where German translation is null' }
            },
            required: ['table']
          }
        },
        {
          name: 'update_translation',
          description: 'Update German translation for a single item',
          inputSchema: {
            type: 'object',
            properties: {
              table: { type: 'string', description: 'Table name' },
              id: { type: 'number', description: 'Record ID' },
              translations: { 
                type: 'object', 
                description: 'Object with column names as keys and German translations as values'
              }
            },
            required: ['table', 'id', 'translations']
          }
        },
        {
          name: 'bulk_update_translations',
          description: 'Update multiple translations in a single transaction',
          inputSchema: {
            type: 'object',
            properties: {
              table: { type: 'string', description: 'Table name' },
              updates: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'number' },
                    translations: { type: 'object' }
                  }
                }
              }
            },
            required: ['table', 'updates']
          }
        },
        {
          name: 'get_translation_progress',
          description: 'Get translation progress statistics for a table',
          inputSchema: {
            type: 'object',
            properties: {
              table: { type: 'string', description: 'Table name' }
            },
            required: ['table']
          }
        }
      ] as Tool[]
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case 'get_translation_items': {
            const params = GetTranslationItemsSchema.parse(args);
            this.validateTableAccess(params.table);
            
            const connection = await pool.getConnection();
            try {
              const columns = this.getTranslatableColumns(params.table);
              const englishColumns = columns.map(col => col.replace('german_', 'english_')).join(', ');
              const germanColumns = columns.join(', ');
              
              let whereClause = '';
              if (params.untranslatedOnly) {
                const nullChecks = columns.map(col => `${col} IS NULL`).join(' OR ');
                whereClause = `WHERE ${nullChecks}`;
              }
              
              const query = `
                SELECT id, ${englishColumns}, ${germanColumns}
                FROM ${params.table}
                ${whereClause}
                LIMIT ? OFFSET ?
              `;
              
              const [rows] = await connection.execute(query, [params.limit, params.offset]);
              
              logger.info(`Fetched ${(rows as any[]).length} items from ${params.table}`);
              
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      table: params.table,
                      items: rows,
                      translatableColumns: columns,
                      fetchedAt: new Date().toISOString()
                    }, null, 2)
                  }
                ]
              };
            } finally {
              connection.release();
            }
          }

          case 'update_translation': {
            const params = UpdateTranslationSchema.parse(args);
            this.validateTableAccess(params.table);
            
            const connection = await pool.getConnection();
            await connection.beginTransaction();
            
            try {
              const allowedColumns = this.getTranslatableColumns(params.table);
              const updates: string[] = [];
              const values: any[] = [];
              
              for (const [column, value] of Object.entries(params.translations)) {
                if (!allowedColumns.includes(column)) {
                  throw new Error(`Column ${column} is not allowed for translation in table ${params.table}`);
                }
                updates.push(`${column} = ?`);
                values.push(value);
                
                const [[current]] = await connection.execute(
                  `SELECT ${column} FROM ${params.table} WHERE id = ?`,
                  [params.id]
                );
                
                await this.auditLog(params.table, params.id, column, (current as any)[column], value);
              }
              
              if (updates.length > 0) {
                updates.push('updated_at = NOW()');
                values.push(params.id);
                
                const updateQuery = `UPDATE ${params.table} SET ${updates.join(', ')} WHERE id = ?`;
                await connection.execute(updateQuery, values);
                
                await connection.commit();
                logger.info(`Updated translations for ${params.table} ID ${params.id}`);
                
                return {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        success: true,
                        table: params.table,
                        id: params.id,
                        updatedColumns: Object.keys(params.translations)
                      })
                    }
                  ]
                };
              }
              
              await connection.rollback();
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ success: false, message: 'No valid columns to update' })
                  }
                ]
              };
            } catch (error) {
              await connection.rollback();
              throw error;
            } finally {
              connection.release();
            }
          }

          case 'bulk_update_translations': {
            const params = BulkUpdateSchema.parse(args);
            this.validateTableAccess(params.table);
            
            const connection = await pool.getConnection();
            await connection.beginTransaction();
            
            try {
              const allowedColumns = this.getTranslatableColumns(params.table);
              let successCount = 0;
              
              for (const update of params.updates) {
                const updates: string[] = [];
                const values: any[] = [];
                
                for (const [column, value] of Object.entries(update.translations)) {
                  if (!allowedColumns.includes(column)) {
                    throw new Error(`Column ${column} is not allowed`);
                  }
                  updates.push(`${column} = ?`);
                  values.push(value);
                  
                  const [[current]] = await connection.execute(
                    `SELECT ${column} FROM ${params.table} WHERE id = ?`,
                    [update.id]
                  );
                  
                  await this.auditLog(params.table, update.id, column, (current as any)[column], value);
                }
                
                if (updates.length > 0) {
                  updates.push('updated_at = NOW()');
                  values.push(update.id);
                  
                  await connection.execute(
                    `UPDATE ${params.table} SET ${updates.join(', ')} WHERE id = ?`,
                    values
                  );
                  successCount++;
                }
              }
              
              await connection.commit();
              logger.info(`Bulk updated ${successCount} items in ${params.table}`);
              
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      success: true,
                      table: params.table,
                      updatedCount: successCount,
                      totalRequested: params.updates.length
                    })
                  }
                ]
              };
            } catch (error) {
              await connection.rollback();
              throw error;
            } finally {
              connection.release();
            }
          }

          case 'get_translation_progress': {
            const { table } = args as { table: string };
            this.validateTableAccess(table);
            
            const connection = await pool.getConnection();
            try {
              const columns = this.getTranslatableColumns(table);
              const stats: any = { table, columns: {} };
              
              for (const column of columns) {
                const [[result]] = await connection.execute(
                  `SELECT 
                    COUNT(*) as total,
                    COUNT(${column}) as translated,
                    COUNT(*) - COUNT(${column}) as untranslated
                   FROM ${table}`,
                  []
                );
                stats.columns[column] = result;
              }
              
              const [[auditStats]] = await connection.execute(
                `SELECT COUNT(DISTINCT record_id) as translatedRecords,
                        COUNT(*) as totalTranslations,
                        MAX(translated_at) as lastTranslation
                 FROM translation_audit 
                 WHERE table_name = ? AND session_id = ?`,
                [table, this.sessionId]
              );
              
              stats.sessionStats = auditStats;
              
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(stats, null, 2)
                  }
                ]
              };
            } finally {
              connection.release();
            }
          }

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        logger.error(`Tool execution error: ${error}`);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: true,
                message: error instanceof Error ? error.message : 'Unknown error'
              })
            }
          ]
        };
      }
    });
  }

  async start() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    logger.info('Translation MCP Server started');
  }
}

const server = new TranslationMCPServer();
server.start().catch((error) => {
  logger.error('Failed to start server:', error);
  process.exit(1);
});