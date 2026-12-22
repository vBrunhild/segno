import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import { Api, Authorization } from "../api.ts";

export const connect = (token: string) =>
  HttpApiClient.make(Api).pipe(
    Effect.provide(
      HttpApiMiddleware.layerClient(Authorization, ({ next, request }) =>
        next(HttpClientRequest.bearerToken(request, token)),
      ),
    ),
  );
