// Drive the actual trusted project window without adding an automation bridge to the release binary.
#define main bundledProjectMain
#import "../../src/native/project-workbench.m"
#undef main

static BOOL waitFor(BOOL (^test)(void)) {
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:8];
    do {
        if (test()) return YES;
        [NSThread sleepForTimeInterval:0.08];
    } while (end.timeIntervalSinceNow > 0);
    return NO;
}
static id evaluate(WKWebView *web, NSString *script) {
    __block id result = nil;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_main_queue(), ^{
        [web evaluateJavaScript:script completionHandler:^(id value, NSError *error) {
            result = value; dispatch_semaphore_signal(done);
        }];
    });
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    return result;
}
static void require(BOOL condition, NSString *message) {
    if (!condition) { fprintf(stderr,"%s\n",message.UTF8String); exit(1); }
}
@interface ProjectFixture : ProjectWindow
@property(nonatomic,copy) NSString *selectedFolder;
@end
@implementation ProjectFixture
- (void)chooseDirectory:(void (^)(NSURL *))complete {
    complete([NSURL fileURLWithPath:self.selectedFolder isDirectory:YES]);
}
@end

int main(void) {
    @autoreleasepool {
        NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        NSDictionary *fixture = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
        NSURL *url = projectURL(fixture[@"entry"]);
        require(url != nil, @"entry URL invalid");
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        ProjectFixture *app = [ProjectFixture new]; app.entry = url; app.selectedFolder = fixture[@"selectedFolder"];
        NSApp.delegate = app;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            require(waitFor(^BOOL{ __block BOOL ready; dispatch_sync(dispatch_get_main_queue(), ^{ready = app.ready;}); return ready; }), @"local project did not load");
            BOOL rendered = waitFor(^BOOL{ return [evaluate(app.web,
                @"document.querySelectorAll('[data-multipane-native-conversation]').length === 2 && !!document.querySelector('.pi-sidebar-project') && !!document.querySelector('form textarea:not([readonly])')") boolValue]; });
            require(rendered, @"the selected dual workbench, sidebar or attachments did not render");
            require([evaluate(app.web,
                @"document.documentElement.style.colorScheme==='dark' && document.documentElement.style.getPropertyValue('--pi-accent')==='#ba91d6' && document.documentElement.style.getPropertyValue('--pi-userMessageBg')==='#262943'") boolValue],
                @"the initial project window did not use the Pi theme");
            require([evaluate(app.web, @"(()=>{const input=document.querySelector('form textarea:not([readonly])').form.querySelector('input[type=file]');const d=new DataTransfer();d.items.add(new File(['native fixture'],'project-attachment.txt'));input.files=d.files;input.dispatchEvent(new Event('change',{bubbles:true}));return true})()") boolValue], @"attachment could not be selected");
            require(waitFor(^BOOL{return [evaluate(app.web,@"document.body.innerText.includes('project-attachment.txt') || !!document.querySelector('[title*=project-attachment]')") boolValue];}),@"attachment was not rendered");
            require([evaluate(app.web, @"[...document.querySelectorAll('button')].find(b=>b.textContent==='分窗分工').click(); true") boolValue],
                @"the assignment action is missing");
            require(waitFor(^BOOL{return [evaluate(app.web,
                @"(()=>{const inputs=document.querySelectorAll('textarea[aria-label$=\"的任务\"]');const common=document.querySelector('textarea[aria-label^=共同背景]');"
                 "if(!common||inputs.length!==2)return false; const fill=(field,value)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value').set.call(field,value);field.dispatchEvent(new Event('input',{bubbles:true}))};"
                 "fill(common,'Shared');fill(inputs[0],'First');fill(inputs[1],'Second');return true})()") boolValue];}),
                @"could not enter both tasks in the native workbench");
            require(waitFor(^BOOL{return [evaluate(app.web,
                @"(()=>{const submit=[...document.querySelectorAll('button')].find(b=>b.textContent==='填入各窗草稿'&&!b.disabled);if(!submit)return false;submit.click();return true})()") boolValue];}),
                @"could not append tasks to the two drafts");
            require(waitFor(^BOOL{return [evaluate(app.web,
                @"[...document.querySelectorAll('textarea[aria-label=会话消息]')].map(t=>t.value).join('|')==='Shared\\n\\nFirst|Shared\\n\\nSecond'") boolValue];}),
                @"the two windows did not receive their own task drafts");
            require(waitFor(^BOOL{return [evaluate(app.web,@"document.querySelector('.dsh-pane-worktree__trigger:has(.dsh-comparison__git-count)').click(); true") boolValue];}),
                @"changed worktree is missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='交叉评审'&&!b.disabled).click(); true") boolValue];}),
                @"cross-review is missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"[...document.querySelectorAll('button')].find(b=>b.textContent==='填入评审草稿'&&!b.disabled).click(); true") boolValue];}),
                @"could not fill the review draft");
            require(waitFor(^BOOL{return [evaluate(app.web,
                @"document.querySelector('textarea[aria-label=广播消息]')?.value.includes('+review-fixture-change') && document.querySelectorAll('textarea[aria-label=会话消息]')[1].value.endsWith('Second')") boolValue];}),
                @"cross-review should fill only the broadcast draft");
            require([evaluate(app.web,@"(()=>{const nav=document.querySelector('nav[aria-label=工作台入口]');const button=[...nav.querySelectorAll('button')].find(b=>b.textContent==='网页对话');if(!button)return false;const original=window.fetch;window.fetch=(url,...args)=>url==='api/web/open'?(window.webOpens=(window.webOpens??0)+1,Promise.resolve({json:()=>Promise.resolve({ok:true,value:true})})):original.call(window,url,...args);button.click();return true})()") boolValue],
                @"native web launcher missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"window.webOpens===1 && document.querySelectorAll('[data-multipane-native-conversation]').length===2 && (document.body.innerText.includes('project-attachment.txt') || !!document.querySelector('[title*=project-attachment]'))") boolValue];}),
                @"opening the native web window should keep the project workbench and its draft mounted");
            // WebKit may start hidden when the fixture has no frontmost window.
            // Drive the full pause/resume contract regardless of its initial visibility.
            require([evaluate(app.web,@"Object.defineProperty(document,'hidden',{configurable:true,value:true}); document.dispatchEvent(new Event('visibilitychange')); true") boolValue],
                @"could not simulate the hidden project window");
            fprintf(stdout,"CHANGE_THEME\n"); fflush(stdout);
            require([evaluate(app.web,@"Object.defineProperty(document,'hidden',{configurable:true,value:false}); document.dispatchEvent(new Event('visibilitychange')); true") boolValue],
                @"could not simulate the visible project window");
            require(waitFor(^BOOL{return [evaluate(app.web,
                @"document.documentElement.style.colorScheme==='light' && document.documentElement.style.getPropertyValue('--pi-accent')==='#2b5596' && !document.documentElement.style.getPropertyValue('--pi-userMessageBg')") boolValue];}),
                @"the open project window did not refresh its Pi theme");
            require([evaluate(app.web,@"document.body.innerText.includes('project-attachment.txt') || !!document.querySelector('[title*=project-attachment]')") boolValue],
                @"refreshing the theme removed the current attachment");
            require([evaluate(app.web,@"(()=>{const b=document.querySelector('button[aria-label=设置]');if(!b)return false;b.click();return true})()") boolValue],@"settings action missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"!!document.querySelector('[aria-label=对比设置]')") boolValue];}),@"settings UI did not open");
            require([evaluate(app.web,@"(()=>{const dialog=document.querySelector('[aria-label=对比设置]');const button=[...dialog.querySelectorAll('button')].find(b=>b.textContent.trim()==='工作树与分支');if(!button)return false;button.click();return true})()") boolValue],
                @"worktree settings tab missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"(()=>{const text=document.querySelector('[aria-label=对比设置]').innerText;return text.includes('工作树清理')&&!text.includes('采纳后取消其他窗口的待发广播')})()") boolValue];}),
                @"Pi must preserve pending broadcasts on adoption while retaining worktree cleanup preferences");
            dispatch_sync(dispatch_get_main_queue(), ^{ require(!app.web.configuration.websiteDataStore.persistent, @"local project should use ephemeral WebKit storage"); });
            NSString *other = fixture[@"other"];
            NSData *encoded = [NSJSONSerialization dataWithJSONObject:@[other] options:0 error:nil];
            NSString *arg = [[NSString alloc] initWithData:encoded encoding:NSUTF8StringEncoding];
            NSString *script = [NSString stringWithFormat:@"(()=>{const u=%@[0];const f=document.createElement('iframe');f.src=u;document.body.append(f);const img=new Image();img.src=u;fetch(u).catch(()=>{});window.open(u);location.assign(u);return true})()", arg];
            (void)evaluate(app.web,script);
            [NSThread sleepForTimeInterval:0.35];
            dispatch_sync(dispatch_get_main_queue(), ^{ require([app.web.URL isEqual:url],@"project navigated away from its own entry"); });
            require([evaluate(app.web,@"!!document.querySelector('[aria-label=对比设置]')") boolValue],@"local page no longer available");
            require([evaluate(app.web,@"window.webkit.messageHandlers.qaskProject.postMessage('arbitrary').catch(()=>window.unknownRejected=true); true") boolValue],
                @"folder picker bridge missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"window.unknownRejected === true") boolValue];}),@"unexpected command reached folder picker");
            require([evaluate(app.web,@"(()=>{const dialog=document.querySelector('[aria-label=对比设置]'); const close=[...dialog.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='关闭' || ['取消','关闭'].includes(b.innerText.trim())); if(!close)return false; close.click(); return true})()") boolValue],@"could not close settings");
            require(waitFor(^BOOL{return [evaluate(app.web,@"!document.querySelector('[aria-label=对比设置]')") boolValue];}),@"settings are still open");
            require([evaluate(app.web,@"document.querySelector('button[aria-label=项目]').click(); true") boolValue],@"project picker missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"(()=>{const button=[...document.querySelectorAll('[aria-label=选择项目] button')].find(b=>b.textContent.trim()==='选择目录');if(!button)return false; button.click(); return true})()") boolValue];}),
                @"native choose-directory action missing");
            require(waitFor(^BOOL{return [evaluate(app.web,@"document.body.innerText.includes('selected folder')") boolValue];}),@"selected folder did not open");
            dispatch_async(dispatch_get_main_queue(), ^{[NSApp terminate:nil];});
        });
        [NSApp run];
    }
    return 0;
}
