import { ERRORS } from '@libs/contracts/constants/errors';

export function validateSnippetContent(snippet: object) {
    if (!Array.isArray(snippet) || snippet.length === 0) {
        return ERRORS.SNIPPET_CANNOT_BE_EMPTY;
    }
    if (snippet.some((item) => Object.keys(item).length === 0)) {
        return ERRORS.SNIPPET_CANNOT_CONTAIN_EMPTY_OBJECTS;
    }
}
