import { TransactionHost } from '@nestjs-cls/transactional';
import { TransactionalAdapterPrisma } from '@nestjs-cls/transactional-adapter-prisma';
import { Prisma } from '@prisma/client';

import { Injectable, Logger } from '@nestjs/common';

import { validateSnippetContent } from '@common/helpers/validate-snippet-content';
import { fail, ok } from '@common/types';
import { ERRORS } from '@libs/contracts/constants/errors';

@Injectable()
export class ClientXraySnippetsService {
    private readonly logger = new Logger(ClientXraySnippetsService.name);

    constructor(private readonly prisma: TransactionHost<TransactionalAdapterPrisma>) {}

    private async list() {
        const snippets = await this.prisma.tx.clientXraySnippets.findMany({
            orderBy: { createdAt: 'asc' },
            select: { name: true, snippet: true },
        });
        return ok({ snippets, total: snippets.length });
    }

    public async getSnippets() {
        try {
            return await this.list();
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GET_SNIPPETS_ERROR);
        }
    }

    public async saveSnippet(name: string, snippet: object[], create: boolean) {
        const validationError = validateSnippetContent(snippet);
        if (validationError) return fail(validationError);

        try {
            const data = { snippet: snippet as Prisma.InputJsonArray };
            const select = { name: true, snippet: true } as const;
            const saved = create
                ? await this.prisma.tx.clientXraySnippets.create({
                      data: { name, ...data },
                      select,
                  })
                : await this.prisma.tx.clientXraySnippets.update({ where: { name }, data, select });
            return ok(saved);
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
                if (error.code === 'P2002') return fail(ERRORS.SNIPPET_NAME_ALREADY_EXISTS);
                if (error.code === 'P2025') return fail(ERRORS.SNIPPET_NOT_FOUND);
            }
            this.logger.error(error);
            return fail(create ? ERRORS.CREATE_CONFIG_PROFILE_ERROR : ERRORS.UPDATE_SNIPPET_ERROR);
        }
    }

    public async deleteSnippet(name: string) {
        try {
            await this.prisma.tx.clientXraySnippets.delete({ where: { name } });
            return ok(true);
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
                return fail(ERRORS.SNIPPET_NOT_FOUND);
            }
            this.logger.error(error);
            return fail(ERRORS.DELETE_SNIPPET_BY_NAME_ERROR);
        }
    }

    public async findByNames(names: string[]): Promise<Map<string, unknown>> {
        if (!names.length) return new Map();
        const rows = await this.prisma.tx.clientXraySnippets.findMany({
            where: { name: { in: names } },
            select: { name: true, snippet: true },
        });
        return new Map(rows.map(({ name, snippet }) => [name, snippet]));
    }
}
