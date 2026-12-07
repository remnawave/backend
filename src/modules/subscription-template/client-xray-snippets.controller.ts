import { createZodDto } from 'nestjs-zod';

import { Body, Controller, HttpStatus, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { Endpoint } from '@common/decorators/base-endpoint';
import { Roles } from '@common/decorators/roles/roles';
import { ApiScopeResource } from '@common/decorators/scopes';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ScopesGuard } from '@common/guards/scopes';
import { errorHandler } from '@common/helpers/error-handler.helper';
import { CLIENT_XRAY_SNIPPETS_CONTROLLER, CONTROLLERS_INFO } from '@libs/contracts/api';
import {
    CreateClientXraySnippetCommand,
    DeleteClientXraySnippetCommand,
    GetClientXraySnippetsCommand,
    UpdateClientXraySnippetCommand,
} from '@libs/contracts/commands';
import { ROLE } from '@libs/contracts/constants';

import {
    CreateSnippetBodyDto,
    DeleteSnippetBodyDto,
    GetSnippetsResponseDto,
    UpdateSnippetBodyDto,
} from '../config-profiles/dtos/snippets.dtos';
import { ClientXraySnippetsService } from './client-xray-snippets.service';

class SaveClientXraySnippetResponseDto extends createZodDto(
    CreateClientXraySnippetCommand.ResponseSchema,
) {}

@ApiBearerAuth('Authorization')
@ApiScopeResource(CONTROLLERS_INFO.CLIENT_XRAY_SNIPPETS.resource)
@ApiTags(CONTROLLERS_INFO.CLIENT_XRAY_SNIPPETS.tag)
@Roles(ROLE.ADMIN, ROLE.API)
@UseGuards(JwtDefaultGuard, RolesGuard, ScopesGuard)
@UseFilters(HttpExceptionFilter)
@Controller(CLIENT_XRAY_SNIPPETS_CONTROLLER)
export class ClientXraySnippetsController {
    constructor(private readonly snippets: ClientXraySnippetsService) {}

    @Endpoint({
        command: GetClientXraySnippetsCommand,
        httpCode: HttpStatus.OK,
        type: GetSnippetsResponseDto,
    })
    async getSnippets(): Promise<GetSnippetsResponseDto> {
        return { response: errorHandler(await this.snippets.getSnippets()) };
    }

    @Endpoint({
        command: CreateClientXraySnippetCommand,
        httpCode: HttpStatus.CREATED,
        type: SaveClientXraySnippetResponseDto,
    })
    async createSnippet(
        @Body() body: CreateSnippetBodyDto,
    ): Promise<SaveClientXraySnippetResponseDto> {
        return {
            response: errorHandler(await this.snippets.saveSnippet(body.name, body.snippet, true)),
        };
    }

    @Endpoint({
        command: UpdateClientXraySnippetCommand,
        httpCode: HttpStatus.OK,
        type: SaveClientXraySnippetResponseDto,
    })
    async updateSnippet(
        @Body() body: UpdateSnippetBodyDto,
    ): Promise<SaveClientXraySnippetResponseDto> {
        return {
            response: errorHandler(await this.snippets.saveSnippet(body.name, body.snippet, false)),
        };
    }

    @Endpoint({ command: DeleteClientXraySnippetCommand, httpCode: HttpStatus.NO_CONTENT })
    async deleteSnippet(@Body() body: DeleteSnippetBodyDto): Promise<void> {
        errorHandler(await this.snippets.deleteSnippet(body.name));
    }
}
