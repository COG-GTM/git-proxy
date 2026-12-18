/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const URL_USERINFO = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/?#@]+@/g;
const URL_QUERY = /(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s?#'"]*)[?#][^\s'"]*/g;

/**
 * Redacts credentials embedded in any URLs found in `text`: userinfo
 * (`https://user:token@host`) and query strings/fragments, which often carry
 * tokens or signatures. Use before logging source URLs or command errors.
 */
export const redactUrlCredentials = (text: string): string =>
  text.replace(URL_USERINFO, '$1<redacted>@').replace(URL_QUERY, '$1?<redacted>');
