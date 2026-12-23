import { HttpEvent, HttpHandler, HttpInterceptor, HttpRequest } from "@angular/common/http";
import { Injectable } from "@angular/core";
import { Observable } from "rxjs";

const READ_TIMEOUT_MS = 15 * 1000;
// Longer than the API's own 20 second limit: giving up on a submit or surrender while the API is still
// working on it would show an error for something that went through
const WRITE_TIMEOUT_MS = 30 * 1000;

// Without a timeout, a request left hanging when the computer sleeps or changes networks can keep the
// spinner up for many minutes. Save uploads and downloads use their own XMLHttpRequest, so they aren't limited.
@Injectable({ providedIn: "root" })
export class TimeoutInterceptor implements HttpInterceptor {
  intercept(req: HttpRequest<unknown>, next: HttpHandler): Observable<HttpEvent<unknown>> {
    const timeout = req.timeout ?? (req.method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);

    return next.handle(req.clone({ timeout }));
  }
}
