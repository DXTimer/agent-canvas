#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>

extern void ac_speech_event(const char *identifier, const char *kind);

@interface ACSpeech : NSObject <AVSpeechSynthesizerDelegate>
@property(nonatomic, strong) AVSpeechSynthesizer *synth;
@property(nonatomic, strong) AVSpeechUtterance *utterance;
@property(nonatomic, copy) NSString *identifier;
@end
@implementation ACSpeech
- (instancetype)init {
    if ((self = [super init])) { self.synth = [AVSpeechSynthesizer new]; self.synth.delegate = self; }
    return self;
}
- (void)send:(NSString *)kind utterance:(AVSpeechUtterance *)utterance {
    if (utterance == self.utterance && self.identifier) ac_speech_event(self.identifier.UTF8String, kind.UTF8String);
}
- (void)speechSynthesizer:(AVSpeechSynthesizer *)s didStartSpeechUtterance:(AVSpeechUtterance *)u { [self send:@"start" utterance:u]; }
- (void)speechSynthesizer:(AVSpeechSynthesizer *)s didFinishSpeechUtterance:(AVSpeechUtterance *)u { [self send:@"end" utterance:u]; }
- (void)speechSynthesizer:(AVSpeechSynthesizer *)s didCancelSpeechUtterance:(AVSpeechUtterance *)u { [self send:@"cancel" utterance:u]; }
- (void)speechSynthesizer:(AVSpeechSynthesizer *)s didPauseSpeechUtterance:(AVSpeechUtterance *)u { [self send:@"pause" utterance:u]; }
- (void)speechSynthesizer:(AVSpeechSynthesizer *)s didContinueSpeechUtterance:(AVSpeechUtterance *)u { [self send:@"resume" utterance:u]; }
@end
static ACSpeech *speech;
static ACSpeech *controller(void) { if (!speech) speech = [ACSpeech new]; return speech; }

char *ac_speech_voices(void) {
    NSMutableArray *voices = [NSMutableArray new];
    NSString *defaultId = [AVSpeechSynthesisVoice voiceWithLanguage:[AVSpeechSynthesisVoice currentLanguageCode]].identifier;
    for (AVSpeechSynthesisVoice *voice in [AVSpeechSynthesisVoice speechVoices]) {
        [voices addObject:@{ @"uri": voice.identifier, @"label": [NSString stringWithFormat:@"%@ (%@)", voice.name, voice.language], @"isDefault": @([voice.identifier isEqualToString:defaultId]) }];
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:voices options:0 error:nil];
    return strdup([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String ?: "[]");
}
void ac_speech_free(char *value) { free(value); }

bool ac_speech_speak(const char *identifier, const char *text, const char *voice, double rate, double volume) {
    ACSpeech *c = controller();
    c.utterance = nil; c.identifier = nil;
    [c.synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    AVSpeechUtterance *u = [AVSpeechUtterance speechUtteranceWithString:[NSString stringWithUTF8String:text]];
    NSString *voiceId = [NSString stringWithUTF8String:voice];
    if (voiceId.length) {
        u.voice = [AVSpeechSynthesisVoice voiceWithIdentifier:voiceId];
        if (!u.voice) return false;
    }
    u.rate = MAX(AVSpeechUtteranceMinimumSpeechRate, MIN(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate));
    u.volume = volume;
    c.identifier = [NSString stringWithUTF8String:identifier]; c.utterance = u;
    [c.synth speakUtterance:u];
    return true;
}
bool ac_speech_control(const char *identifier, const char *action) {
    ACSpeech *c = controller();
    if (![c.identifier isEqualToString:[NSString stringWithUTF8String:identifier]]) return true;
    NSString *command = [NSString stringWithUTF8String:action];
    if ([command isEqualToString:@"cancel"]) {
        c.utterance = nil; c.identifier = nil;
        [c.synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    } else if ([command isEqualToString:@"pause"]) {
        [c.synth pauseSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    } else if ([command isEqualToString:@"resume"]) {
        [c.synth continueSpeaking];
    } else return false;
    return true;
}
