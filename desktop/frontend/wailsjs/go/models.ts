export namespace accounts {
	
	export class Account {
	    id: string;
	    label: string;
	    platform: string;
	    remark: string;
	    revision: number;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Account(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.label = source["label"];
	        this.platform = source["platform"];
	        this.remark = source["remark"];
	        this.revision = source["revision"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}

}

export namespace aiagent {
	
	export class ConfigView {
	    mode: string;
	    baseUrl: string;
	    model: string;
	    hasApiKey: boolean;
	    apiKeyPreview?: string;
	    autoApprove: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ConfigView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.mode = source["mode"];
	        this.baseUrl = source["baseUrl"];
	        this.model = source["model"];
	        this.hasApiKey = source["hasApiKey"];
	        this.apiKeyPreview = source["apiKeyPreview"];
	        this.autoApprove = source["autoApprove"];
	    }
	}
	export class Conversation {
	    id: string;
	    title: string;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Conversation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.title = source["title"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class Message {
	    id: string;
	    conversationId: string;
	    role: string;
	    content: string;
	    plan?: automation.Step[];
	    profileIds?: string[];
	    runStatus?: string;
	    createdAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Message(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.conversationId = source["conversationId"];
	        this.role = source["role"];
	        this.content = source["content"];
	        this.plan = this.convertValues(source["plan"], automation.Step);
	        this.profileIds = source["profileIds"];
	        this.runStatus = source["runStatus"];
	        this.createdAt = source["createdAt"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SendResult {
	    conversation: Conversation;
	    userMessage: Message;
	    assistantMessage: Message;
	
	    static createFrom(source: any = {}) {
	        return new SendResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.conversation = this.convertValues(source["conversation"], Conversation);
	        this.userMessage = this.convertValues(source["userMessage"], Message);
	        this.assistantMessage = this.convertValues(source["assistantMessage"], Message);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace automation {
	
	export class Step {
	    action: string;
	    url?: string;
	    target?: string;
	    selector?: string;
	    text?: string;
	    expression?: string;
	    waitMs?: number;
	    label?: string;
	
	    static createFrom(source: any = {}) {
	        return new Step(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.action = source["action"];
	        this.url = source["url"];
	        this.target = source["target"];
	        this.selector = source["selector"];
	        this.text = source["text"];
	        this.expression = source["expression"];
	        this.waitMs = source["waitMs"];
	        this.label = source["label"];
	    }
	}
	export class HubItem {
	    id: string;
	    name: string;
	    description: string;
	    category: string;
	    badge: string;
	    version: string;
	    steps: Step[];
	    skillName?: string;
	
	    static createFrom(source: any = {}) {
	        return new HubItem(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.description = source["description"];
	        this.category = source["category"];
	        this.badge = source["badge"];
	        this.version = source["version"];
	        this.steps = this.convertValues(source["steps"], Step);
	        this.skillName = source["skillName"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class StepLog {
	    index: number;
	    action: string;
	    status: string;
	    detail?: string;
	    output?: string;
	    durationMs: number;
	
	    static createFrom(source: any = {}) {
	        return new StepLog(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.index = source["index"];
	        this.action = source["action"];
	        this.status = source["status"];
	        this.detail = source["detail"];
	        this.output = source["output"];
	        this.durationMs = source["durationMs"];
	    }
	}
	export class Run {
	    id: string;
	    taskId: string;
	    taskName: string;
	    profileId: string;
	    status: string;
	    startedAt: string;
	    endedAt?: string;
	    currentStep: number;
	    totalSteps: number;
	    error?: string;
	    logs: StepLog[];
	
	    static createFrom(source: any = {}) {
	        return new Run(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.taskId = source["taskId"];
	        this.taskName = source["taskName"];
	        this.profileId = source["profileId"];
	        this.status = source["status"];
	        this.startedAt = source["startedAt"];
	        this.endedAt = source["endedAt"];
	        this.currentStep = source["currentStep"];
	        this.totalSteps = source["totalSteps"];
	        this.error = source["error"];
	        this.logs = this.convertValues(source["logs"], StepLog);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class Skill {
	    id: string;
	    name: string;
	    content: string;
	    enabled: boolean;
	    builtin: boolean;
	    source: string;
	    version: string;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Skill(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.content = source["content"];
	        this.enabled = source["enabled"];
	        this.builtin = source["builtin"];
	        this.source = source["source"];
	        this.version = source["version"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	
	
	export class Task {
	    id: string;
	    name: string;
	    templateId?: string;
	    profileIds: string[];
	    steps: Step[];
	    intervalSeconds: number;
	    enabled: boolean;
	    status: string;
	    lastRunAt?: string;
	    nextRunAt?: string;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Task(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.templateId = source["templateId"];
	        this.profileIds = source["profileIds"];
	        this.steps = this.convertValues(source["steps"], Step);
	        this.intervalSeconds = source["intervalSeconds"];
	        this.enabled = source["enabled"];
	        this.status = source["status"];
	        this.lastRunAt = source["lastRunAt"];
	        this.nextRunAt = source["nextRunAt"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class Template {
	    id: string;
	    name: string;
	    description: string;
	    category: string;
	    source: string;
	    version: string;
	    steps: Step[];
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Template(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.description = source["description"];
	        this.category = source["category"];
	        this.source = source["source"];
	        this.version = source["version"];
	        this.steps = this.convertValues(source["steps"], Step);
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace browserconfig {
	
	export class Capability {
	    supported: boolean;
	    evidence: string;
	    reason: string;
	
	    static createFrom(source: any = {}) {
	        return new Capability(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.supported = source["supported"];
	        this.evidence = source["evidence"];
	        this.reason = source["reason"];
	    }
	}
	export class Target {
	    kernel: string;
	    tag: string;
	    platform: kernels.Platform;
	    archiveSha256: string;
	    treeSha256: string;
	
	    static createFrom(source: any = {}) {
	        return new Target(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.platform = this.convertValues(source["platform"], kernels.Platform);
	        this.archiveSha256 = source["archiveSha256"];
	        this.treeSha256 = source["treeSha256"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class Capabilities {
	    target: Target;
	    artifactReviewed: boolean;
	    versionObserved?: string;
	    managedProfileDirectory: Capability;
	    uiLanguage: Capability;
	    uiTheme: Capability;
	
	    static createFrom(source: any = {}) {
	        return new Capabilities(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.target = this.convertValues(source["target"], Target);
	        this.artifactReviewed = source["artifactReviewed"];
	        this.versionObserved = source["versionObserved"];
	        this.managedProfileDirectory = this.convertValues(source["managedProfileDirectory"], Capability);
	        this.uiLanguage = this.convertValues(source["uiLanguage"], Capability);
	        this.uiTheme = this.convertValues(source["uiTheme"], Capability);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class Config {
	    schema: number;
	    uiLanguage: string;
	    uiTheme: string;
	
	    static createFrom(source: any = {}) {
	        return new Config(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.schema = source["schema"];
	        this.uiLanguage = source["uiLanguage"];
	        this.uiTheme = source["uiTheme"];
	    }
	}

}

export namespace extensions {
	
	export class PermissionSummary {
	    permissions: string[];
	    optionalPermissions: string[];
	    hostPermissions: string[];
	    optionalHostPermissions: string[];
	    contentScriptMatches: string[];
	
	    static createFrom(source: any = {}) {
	        return new PermissionSummary(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.permissions = source["permissions"];
	        this.optionalPermissions = source["optionalPermissions"];
	        this.hostPermissions = source["hostPermissions"];
	        this.optionalHostPermissions = source["optionalHostPermissions"];
	        this.contentScriptMatches = source["contentScriptMatches"];
	    }
	}
	export class Metadata {
	    name: string;
	    version: string;
	    versionName?: string;
	    description?: string;
	    manifestVersion: number;
	    localizationUnresolved?: boolean;
	    declaredPermissions: PermissionSummary;
	
	    static createFrom(source: any = {}) {
	        return new Metadata(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.version = source["version"];
	        this.versionName = source["versionName"];
	        this.description = source["description"];
	        this.manifestVersion = source["manifestVersion"];
	        this.localizationUnresolved = source["localizationUnresolved"];
	        this.declaredPermissions = this.convertValues(source["declaredPermissions"], PermissionSummary);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace kernelcfg {
	
	export class Capabilities {
	    family: string;
	    platforms: string[];
	    crossOSRendering: boolean;
	    platformVersion: boolean;
	    brand: boolean;
	    brands: string[];
	    brandVersion: boolean;
	    seedDriven: boolean;
	    hardwareConcurrency: boolean;
	    language: boolean;
	    acceptLanguage: boolean;
	    timezone: boolean;
	    webrtcPolicy: boolean;
	    disableSpoofing: string[];
	    screen: boolean;
	    proxy: boolean;
	    proxyAuth: boolean;
	    arbitraryUserAgent: boolean;
	
	    static createFrom(source: any = {}) {
	        return new Capabilities(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.family = source["family"];
	        this.platforms = source["platforms"];
	        this.crossOSRendering = source["crossOSRendering"];
	        this.platformVersion = source["platformVersion"];
	        this.brand = source["brand"];
	        this.brands = source["brands"];
	        this.brandVersion = source["brandVersion"];
	        this.seedDriven = source["seedDriven"];
	        this.hardwareConcurrency = source["hardwareConcurrency"];
	        this.language = source["language"];
	        this.acceptLanguage = source["acceptLanguage"];
	        this.timezone = source["timezone"];
	        this.webrtcPolicy = source["webrtcPolicy"];
	        this.disableSpoofing = source["disableSpoofing"];
	        this.screen = source["screen"];
	        this.proxy = source["proxy"];
	        this.proxyAuth = source["proxyAuth"];
	        this.arbitraryUserAgent = source["arbitraryUserAgent"];
	    }
	}
	export class Screen {
	    width: number;
	    height: number;
	    availWidth: number;
	    availHeight: number;
	    devicePixelRatio: number;
	
	    static createFrom(source: any = {}) {
	        return new Screen(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.width = source["width"];
	        this.height = source["height"];
	        this.availWidth = source["availWidth"];
	        this.availHeight = source["availHeight"];
	        this.devicePixelRatio = source["devicePixelRatio"];
	    }
	}
	export class Config {
	    schema: number;
	    family: string;
	    seed: number;
	    platform: string;
	    platformVersion?: string;
	    brand?: string;
	    brandVersion?: string;
	    userAgent?: string;
	    hardwareConcurrency?: number;
	    language: string;
	    timezone?: string;
	    webrtc?: string;
	    disableSpoofing?: string[];
	    screen?: Screen;
	
	    static createFrom(source: any = {}) {
	        return new Config(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.schema = source["schema"];
	        this.family = source["family"];
	        this.seed = source["seed"];
	        this.platform = source["platform"];
	        this.platformVersion = source["platformVersion"];
	        this.brand = source["brand"];
	        this.brandVersion = source["brandVersion"];
	        this.userAgent = source["userAgent"];
	        this.hardwareConcurrency = source["hardwareConcurrency"];
	        this.language = source["language"];
	        this.timezone = source["timezone"];
	        this.webrtc = source["webrtc"];
	        this.disableSpoofing = source["disableSpoofing"];
	        this.screen = this.convertValues(source["screen"], Screen);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class Locale {
	    language: string;
	    timezone: string;
	    region: string;
	
	    static createFrom(source: any = {}) {
	        return new Locale(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.language = source["language"];
	        this.timezone = source["timezone"];
	        this.region = source["region"];
	    }
	}
	export class Options {
	    locales: Locale[];
	    brands: string[];
	    cores: number[];
	    platforms: string[];
	
	    static createFrom(source: any = {}) {
	        return new Options(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.locales = this.convertValues(source["locales"], Locale);
	        this.brands = source["brands"];
	        this.cores = source["cores"];
	        this.platforms = source["platforms"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace kernels {
	
	export class Asset {
	    id: number;
	    name: string;
	    url: string;
	    size: number;
	    sha256: string;
	    format: string;
	
	    static createFrom(source: any = {}) {
	        return new Asset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.url = source["url"];
	        this.size = source["size"];
	        this.sha256 = source["sha256"];
	        this.format = source["format"];
	    }
	}
	export class CacheStats {
	    archiveCount: number;
	    archiveBytes: number;
	    partialCount: number;
	    partialBytes: number;
	    lockCount: number;
	    unknownCount: number;
	    unprovenCount: number;
	
	    static createFrom(source: any = {}) {
	        return new CacheStats(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.archiveCount = source["archiveCount"];
	        this.archiveBytes = source["archiveBytes"];
	        this.partialCount = source["partialCount"];
	        this.partialBytes = source["partialBytes"];
	        this.lockCount = source["lockCount"];
	        this.unknownCount = source["unknownCount"];
	        this.unprovenCount = source["unprovenCount"];
	    }
	}
	export class Platform {
	    os: string;
	    arch: string;
	
	    static createFrom(source: any = {}) {
	        return new Platform(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.os = source["os"];
	        this.arch = source["arch"];
	    }
	}

}

export namespace legacymigration {
	
	export class AssignmentPlan {
	    sourceRow: string;
	    legacyProfileId?: string;
	    legacyExtensionId?: string;
	    link: string;
	    disposition: string;
	    issues: string[];
	
	    static createFrom(source: any = {}) {
	        return new AssignmentPlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceRow = source["sourceRow"];
	        this.legacyProfileId = source["legacyProfileId"];
	        this.legacyExtensionId = source["legacyExtensionId"];
	        this.link = source["link"];
	        this.disposition = source["disposition"];
	        this.issues = source["issues"];
	    }
	}
	export class ExtensionPlan {
	    sourceRow: string;
	    legacyId?: string;
	    payload: string;
	    disposition: string;
	    issues: string[];
	
	    static createFrom(source: any = {}) {
	        return new ExtensionPlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceRow = source["sourceRow"];
	        this.legacyId = source["legacyId"];
	        this.payload = source["payload"];
	        this.disposition = source["disposition"];
	        this.issues = source["issues"];
	    }
	}
	export class GroupPlan {
	    sourceRow: string;
	    legacyId?: string;
	    name?: string;
	    payload: string;
	    disposition: string;
	    issues: string[];
	
	    static createFrom(source: any = {}) {
	        return new GroupPlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceRow = source["sourceRow"];
	        this.legacyId = source["legacyId"];
	        this.name = source["name"];
	        this.payload = source["payload"];
	        this.disposition = source["disposition"];
	        this.issues = source["issues"];
	    }
	}
	export class ProfilePlan {
	    sourceRow: string;
	    legacyId?: string;
	    name?: string;
	    legacyGroupId?: string;
	    groupLink: string;
	    legacyNumber?: number;
	    status: string;
	    payload: string;
	    familyHint?: string;
	    versionHint?: string;
	    versionRequest: string;
	    requiresInstalledGenerationMapping: boolean;
	    requiresBrowserDataCompatibilityReview: boolean;
	    disposition: string;
	    issues: string[];
	
	    static createFrom(source: any = {}) {
	        return new ProfilePlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceRow = source["sourceRow"];
	        this.legacyId = source["legacyId"];
	        this.name = source["name"];
	        this.legacyGroupId = source["legacyGroupId"];
	        this.groupLink = source["groupLink"];
	        this.legacyNumber = source["legacyNumber"];
	        this.status = source["status"];
	        this.payload = source["payload"];
	        this.familyHint = source["familyHint"];
	        this.versionHint = source["versionHint"];
	        this.versionRequest = source["versionRequest"];
	        this.requiresInstalledGenerationMapping = source["requiresInstalledGenerationMapping"];
	        this.requiresBrowserDataCompatibilityReview = source["requiresBrowserDataCompatibilityReview"];
	        this.disposition = source["disposition"];
	        this.issues = source["issues"];
	    }
	}
	export class PlanSummary {
	    groupCandidates: number;
	    groupBlocked: number;
	    profileCandidates: number;
	    profileBlocked: number;
	    profileArchived: number;
	    opaqueProfiles: number;
	    danglingGroupLinks: number;
	    archivedExtensions: number;
	    archivedAssignments: number;
	    danglingAssignments: number;
	    invalidAssignments: number;
	    additionalColumns: number;
	    additionalSchemaObjects: number;
	    activeRows: number;
	    recycledRows: number;
	    unknownStatusRows: number;
	
	    static createFrom(source: any = {}) {
	        return new PlanSummary(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.groupCandidates = source["groupCandidates"];
	        this.groupBlocked = source["groupBlocked"];
	        this.profileCandidates = source["profileCandidates"];
	        this.profileBlocked = source["profileBlocked"];
	        this.profileArchived = source["profileArchived"];
	        this.opaqueProfiles = source["opaqueProfiles"];
	        this.danglingGroupLinks = source["danglingGroupLinks"];
	        this.archivedExtensions = source["archivedExtensions"];
	        this.archivedAssignments = source["archivedAssignments"];
	        this.danglingAssignments = source["danglingAssignments"];
	        this.invalidAssignments = source["invalidAssignments"];
	        this.additionalColumns = source["additionalColumns"];
	        this.additionalSchemaObjects = source["additionalSchemaObjects"];
	        this.activeRows = source["activeRows"];
	        this.recycledRows = source["recycledRows"];
	        this.unknownStatusRows = source["unknownStatusRows"];
	    }
	}
	export class Report {
	    profiles: number;
	    activeProfiles: number;
	    trashedProfiles: number;
	    unclassifiedTrashStatus: number;
	    groups: number;
	    extensions: number;
	    assignments: number;
	    metaRows: number;
	    profileDecodeFailures: number;
	    recordDecodeFailures: number;
	    safeStorageHeaders: number;
	    aesHeaders: number;
	    otherPayload: number;
	    extraTables: number;
	
	    static createFrom(source: any = {}) {
	        return new Report(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profiles = source["profiles"];
	        this.activeProfiles = source["activeProfiles"];
	        this.trashedProfiles = source["trashedProfiles"];
	        this.unclassifiedTrashStatus = source["unclassifiedTrashStatus"];
	        this.groups = source["groups"];
	        this.extensions = source["extensions"];
	        this.assignments = source["assignments"];
	        this.metaRows = source["metaRows"];
	        this.profileDecodeFailures = source["profileDecodeFailures"];
	        this.recordDecodeFailures = source["recordDecodeFailures"];
	        this.safeStorageHeaders = source["safeStorageHeaders"];
	        this.aesHeaders = source["aesHeaders"];
	        this.otherPayload = source["otherPayload"];
	        this.extraTables = source["extraTables"];
	    }
	}
	export class MigrationPlan {
	    schema: number;
	    sourceSHA256: string;
	    sourceBytes: number;
	    planSHA256: string;
	    sourceReport: Report;
	    summary: PlanSummary;
	    groups: GroupPlan[];
	    profiles: ProfilePlan[];
	    extensions: ExtensionPlan[];
	    assignments: AssignmentPlan[];
	    globalIssues: string[];
	    requiresUserApproval: boolean;
	    requiresExplicitKernelMappings: boolean;
	    applyAllowed: boolean;
	
	    static createFrom(source: any = {}) {
	        return new MigrationPlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.schema = source["schema"];
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.sourceBytes = source["sourceBytes"];
	        this.planSHA256 = source["planSHA256"];
	        this.sourceReport = this.convertValues(source["sourceReport"], Report);
	        this.summary = this.convertValues(source["summary"], PlanSummary);
	        this.groups = this.convertValues(source["groups"], GroupPlan);
	        this.profiles = this.convertValues(source["profiles"], ProfilePlan);
	        this.extensions = this.convertValues(source["extensions"], ExtensionPlan);
	        this.assignments = this.convertValues(source["assignments"], AssignmentPlan);
	        this.globalIssues = source["globalIssues"];
	        this.requiresUserApproval = source["requiresUserApproval"];
	        this.requiresExplicitKernelMappings = source["requiresExplicitKernelMappings"];
	        this.applyAllowed = source["applyAllowed"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	

}

export namespace main {
	
	export class AccountDeletion {
	    id: string;
	    deleted: boolean;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new AccountDeletion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.deleted = source["deleted"];
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class AccountMutation {
	    account: accounts.Account;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new AccountMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.account = this.convertValues(source["account"], accounts.Account);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class BatchCreateRequest {
	    prefix: string;
	    count: number;
	    groupId: string;
	    family: string;
	    version: string;
	    digest: string;
	    proxyId?: string;
	    extensionIds?: string[];
	    openBlankPage?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new BatchCreateRequest(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.prefix = source["prefix"];
	        this.count = source["count"];
	        this.groupId = source["groupId"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.digest = source["digest"];
	        this.proxyId = source["proxyId"];
	        this.extensionIds = source["extensionIds"];
	        this.openBlankPage = source["openBlankPage"];
	    }
	}
	export class ProfileView {
	    id: string;
	    name: string;
	    groupId: string;
	    family: string;
	    version: string;
	    kernelDigest: string;
	    revision: number;
	    previewNumber?: number;
	    favorite: boolean;
	    remark: string;
	    archived: boolean;
	    openBlankPage: boolean;
	    fingerprint?: kernelcfg.Config;
	    proxyId?: string;
	    extensionIds?: profiledb.ExtensionSet;
	
	    static createFrom(source: any = {}) {
	        return new ProfileView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.groupId = source["groupId"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.kernelDigest = source["kernelDigest"];
	        this.revision = source["revision"];
	        this.previewNumber = source["previewNumber"];
	        this.favorite = source["favorite"];
	        this.remark = source["remark"];
	        this.archived = source["archived"];
	        this.openBlankPage = source["openBlankPage"];
	        this.fingerprint = this.convertValues(source["fingerprint"], kernelcfg.Config);
	        this.proxyId = source["proxyId"];
	        this.extensionIds = this.convertValues(source["extensionIds"], profiledb.ExtensionSet);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class BatchCreateResult {
	    created: ProfileView[];
	    notCreated: number;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new BatchCreateResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.created = this.convertValues(source["created"], ProfileView);
	        this.notCreated = source["notCreated"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class CacheClearResult {
	    profileId: string;
	    removedBytes: number;
	    removedDirs: number;
	
	    static createFrom(source: any = {}) {
	        return new CacheClearResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.removedBytes = source["removedBytes"];
	        this.removedDirs = source["removedDirs"];
	    }
	}
	export class ClientUpdateInfo {
	    current: string;
	    latest: string;
	    available: boolean;
	    url?: string;
	    note: string;
	
	    static createFrom(source: any = {}) {
	        return new ClientUpdateInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.current = source["current"];
	        this.latest = source["latest"];
	        this.available = source["available"];
	        this.url = source["url"];
	        this.note = source["note"];
	    }
	}
	export class EmptyGroupDeletion {
	    id: string;
	    deleted: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new EmptyGroupDeletion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.deleted = source["deleted"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class ExtensionView {
	    id: string;
	    sha256: string;
	    source: string;
	    metadata: extensions.Metadata;
	    fileCount: number;
	    sizeBytes: number;
	    importedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new ExtensionView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.sha256 = source["sha256"];
	        this.source = source["source"];
	        this.metadata = this.convertValues(source["metadata"], extensions.Metadata);
	        this.fileCount = source["fileCount"];
	        this.sizeBytes = source["sizeBytes"];
	        this.importedAt = source["importedAt"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ExtensionImportResult {
	    extension: ExtensionView;
	    duplicate: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ExtensionImportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.extension = this.convertValues(source["extension"], ExtensionView);
	        this.duplicate = source["duplicate"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ExtensionSelection {
	    token?: string;
	    extension?: ExtensionView;
	    cancelled: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ExtensionSelection(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.token = source["token"];
	        this.extension = this.convertValues(source["extension"], ExtensionView);
	        this.cancelled = source["cancelled"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class FingerprintCapabilitiesView {
	    family: string;
	    capabilities: kernelcfg.Capabilities;
	    options: kernelcfg.Options;
	    hostPlatform: string;
	
	    static createFrom(source: any = {}) {
	        return new FingerprintCapabilitiesView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.family = source["family"];
	        this.capabilities = this.convertValues(source["capabilities"], kernelcfg.Capabilities);
	        this.options = this.convertValues(source["options"], kernelcfg.Options);
	        this.hostPlatform = source["hostPlatform"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class FingerprintMutation {
	    profile: ProfileView;
	    fingerprint?: kernelcfg.Config;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new FingerprintMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.fingerprint = this.convertValues(source["fingerprint"], kernelcfg.Config);
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class GroupMutation {
	    group: profiledb.Group;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new GroupMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.group = this.convertValues(source["group"], profiledb.Group);
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class InstalledKernel {
	    payloadBytes?: number;
	    kernel: string;
	    tag: string;
	    sha256: string;
	    state: string;
	    error?: string;
	    prereleaseKnown: boolean;
	    prerelease: boolean;
	
	    static createFrom(source: any = {}) {
	        return new InstalledKernel(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.payloadBytes = source["payloadBytes"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.sha256 = source["sha256"];
	        this.state = source["state"];
	        this.error = source["error"];
	        this.prereleaseKnown = source["prereleaseKnown"];
	        this.prerelease = source["prerelease"];
	    }
	}
	export class KernelCacheClearReceipt {
	    removed: number;
	    failures?: string[];
	    status: string;
	
	    static createFrom(source: any = {}) {
	        return new KernelCacheClearReceipt(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.removed = source["removed"];
	        this.failures = source["failures"];
	        this.status = source["status"];
	    }
	}
	export class KernelCacheStats {
	    status: string;
	    totals?: kernels.CacheStats;
	
	    static createFrom(source: any = {}) {
	        return new KernelCacheStats(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = source["status"];
	        this.totals = this.convertValues(source["totals"], kernels.CacheStats);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class KernelInstallStatus {
	    id: string;
	    kernel: string;
	    tag: string;
	    state: string;
	    received: number;
	    total: number;
	    error?: string;
	
	    static createFrom(source: any = {}) {
	        return new KernelInstallStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.state = source["state"];
	        this.received = source["received"];
	        this.total = source["total"];
	        this.error = source["error"];
	    }
	}
	export class KernelReferenceReport {
	    status: string;
	    kernel?: string;
	    tag?: string;
	    sha256?: string;
	    counts?: profiledb.KernelReferences;
	
	    static createFrom(source: any = {}) {
	        return new KernelReferenceReport(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = source["status"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.sha256 = source["sha256"];
	        this.counts = this.convertValues(source["counts"], profiledb.KernelReferences);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class KernelRemovalReceipt {
	    kernel: string;
	    sha256: string;
	    removed: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new KernelRemovalReceipt(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.sha256 = source["sha256"];
	        this.removed = source["removed"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class KernelUpdate {
	    kernel: string;
	    latestStable?: string;
	    latestPrerelease?: string;
	    installed: string[];
	    updateAvailable: boolean;
	    status: string;
	
	    static createFrom(source: any = {}) {
	        return new KernelUpdate(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.latestStable = source["latestStable"];
	        this.latestPrerelease = source["latestPrerelease"];
	        this.installed = source["installed"];
	        this.updateAvailable = source["updateAvailable"];
	        this.status = source["status"];
	    }
	}
	export class KernelVersion {
	    kernel: string;
	    tag: string;
	    publishedAt: string;
	    prerelease: boolean;
	    asset: kernels.Asset;
	
	    static createFrom(source: any = {}) {
	        return new KernelVersion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.publishedAt = source["publishedAt"];
	        this.prerelease = source["prerelease"];
	        this.asset = this.convertValues(source["asset"], kernels.Asset);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class LocalAPIStatus {
	    enabled: boolean;
	    address?: string;
	    readOnly: boolean;
	
	    static createFrom(source: any = {}) {
	        return new LocalAPIStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.enabled = source["enabled"];
	        this.address = source["address"];
	        this.readOnly = source["readOnly"];
	    }
	}
	export class LocalAPIEnabled {
	    status: LocalAPIStatus;
	    token: string;
	
	    static createFrom(source: any = {}) {
	        return new LocalAPIEnabled(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = this.convertValues(source["status"], LocalAPIStatus);
	        this.token = source["token"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class LocalKernelCheck {
	    cancelled: boolean;
	    fileName?: string;
	    family?: string;
	    format?: string;
	    sizeBytes?: number;
	    sha256?: string;
	    note?: string;
	
	    static createFrom(source: any = {}) {
	        return new LocalKernelCheck(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.cancelled = source["cancelled"];
	        this.fileName = source["fileName"];
	        this.family = source["family"];
	        this.format = source["format"];
	        this.sizeBytes = source["sizeBytes"];
	        this.sha256 = source["sha256"];
	        this.note = source["note"];
	    }
	}
	export class MigrationGroupStageApplyResult {
	    sourceSHA256: string;
	    planSHA256: string;
	    manifestSHA256: string;
	    groupCount: number;
	    created: number;
	    previouslyApplied: boolean;
	    durabilityUncertain: boolean;
	    groups: profiledb.GroupImportRowResult[];
	
	    static createFrom(source: any = {}) {
	        return new MigrationGroupStageApplyResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.planSHA256 = source["planSHA256"];
	        this.manifestSHA256 = source["manifestSHA256"];
	        this.groupCount = source["groupCount"];
	        this.created = source["created"];
	        this.previouslyApplied = source["previouslyApplied"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	        this.groups = this.convertValues(source["groups"], profiledb.GroupImportRowResult);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class MigrationGroupStageReviewedRow {
	    id: string;
	    sourceRow: string;
	    legacyId: string;
	    name: string;
	
	    static createFrom(source: any = {}) {
	        return new MigrationGroupStageReviewedRow(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.sourceRow = source["sourceRow"];
	        this.legacyId = source["legacyId"];
	        this.name = source["name"];
	    }
	}
	export class MigrationGroupStageReview {
	    ticket: string;
	    sourceSHA256: string;
	    planSHA256: string;
	    manifestSHA256: string;
	    groupCount: number;
	    groups: MigrationGroupStageReviewedRow[];
	
	    static createFrom(source: any = {}) {
	        return new MigrationGroupStageReview(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ticket = source["ticket"];
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.planSHA256 = source["planSHA256"];
	        this.manifestSHA256 = source["manifestSHA256"];
	        this.groupCount = source["groupCount"];
	        this.groups = this.convertValues(source["groups"], MigrationGroupStageReviewedRow);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class MigrationGroupStageSelection {
	    cancelled: boolean;
	    review?: MigrationGroupStageReview;
	
	    static createFrom(source: any = {}) {
	        return new MigrationGroupStageSelection(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.cancelled = source["cancelled"];
	        this.review = this.convertValues(source["review"], MigrationGroupStageReview);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class MigrationProfileApplyResult {
	    sourceSHA256: string;
	    planSHA256: string;
	    sourceRow: string;
	    targetProfileId: string;
	    previewNumber?: number;
	    status: string;
	    previouslyImported: boolean;
	    exactSource: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileApplyResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.planSHA256 = source["planSHA256"];
	        this.sourceRow = source["sourceRow"];
	        this.targetProfileId = source["targetProfileId"];
	        this.previewNumber = source["previewNumber"];
	        this.status = source["status"];
	        this.previouslyImported = source["previouslyImported"];
	        this.exactSource = source["exactSource"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class MigrationProfileInspectResult {
	    found: boolean;
	    previous?: MigrationProfileApplyResult;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileInspectResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.found = source["found"];
	        this.previous = this.convertValues(source["previous"], MigrationProfileApplyResult);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class MigrationProfileReviewedTarget {
	    name: string;
	    groupId: string;
	    groupName: string;
	    groupRevision: number;
	    family: string;
	    kernel: string;
	    tag: string;
	    sha256: string;
	    treeSHA256: string;
	    prereleaseKnown: boolean;
	    prerelease: boolean;
	    acceptPrerelease: boolean;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileReviewedTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.groupId = source["groupId"];
	        this.groupName = source["groupName"];
	        this.groupRevision = source["groupRevision"];
	        this.family = source["family"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.sha256 = source["sha256"];
	        this.treeSHA256 = source["treeSHA256"];
	        this.prereleaseKnown = source["prereleaseKnown"];
	        this.prerelease = source["prerelease"];
	        this.acceptPrerelease = source["acceptPrerelease"];
	    }
	}
	export class MigrationProfileReview {
	    ticket: string;
	    reviewSHA256: string;
	    sourceSHA256: string;
	    planSHA256: string;
	    sourceRow: string;
	    legacyId: string;
	    sourceName: string;
	    familyHint: string;
	    versionRequest: string;
	    versionHint: string;
	    legacyGroupId: string;
	    groupLink: string;
	    target: MigrationProfileReviewedTarget;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileReview(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ticket = source["ticket"];
	        this.reviewSHA256 = source["reviewSHA256"];
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.planSHA256 = source["planSHA256"];
	        this.sourceRow = source["sourceRow"];
	        this.legacyId = source["legacyId"];
	        this.sourceName = source["sourceName"];
	        this.familyHint = source["familyHint"];
	        this.versionRequest = source["versionRequest"];
	        this.versionHint = source["versionHint"];
	        this.legacyGroupId = source["legacyGroupId"];
	        this.groupLink = source["groupLink"];
	        this.target = this.convertValues(source["target"], MigrationProfileReviewedTarget);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class MigrationProfileReviewSelection {
	    review?: MigrationProfileReview;
	    previous?: MigrationProfileApplyResult;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileReviewSelection(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.review = this.convertValues(source["review"], MigrationProfileReview);
	        this.previous = this.convertValues(source["previous"], MigrationProfileApplyResult);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class MigrationProfileTargetSelection {
	    name: string;
	    groupId: string;
	    groupRevision: number;
	    kernel: string;
	    tag: string;
	    sha256: string;
	    acceptPrerelease: boolean;
	
	    static createFrom(source: any = {}) {
	        return new MigrationProfileTargetSelection(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.groupId = source["groupId"];
	        this.groupRevision = source["groupRevision"];
	        this.kernel = source["kernel"];
	        this.tag = source["tag"];
	        this.sha256 = source["sha256"];
	        this.acceptPrerelease = source["acceptPrerelease"];
	    }
	}
	export class MigrationSelection {
	    cancelled: boolean;
	    plan?: legacymigration.MigrationPlan;
	
	    static createFrom(source: any = {}) {
	        return new MigrationSelection(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.cancelled = source["cancelled"];
	        this.plan = this.convertValues(source["plan"], legacymigration.MigrationPlan);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewBackup {
	    id: string;
	    profileId: string;
	    family: string;
	    version: string;
	    kernelDigest: string;
	    revision: number;
	    bytes: number;
	    createdAt: string;
	
	    static createFrom(source: any = {}) {
	        return new PreviewBackup(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.profileId = source["profileId"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.kernelDigest = source["kernelDigest"];
	        this.revision = source["revision"];
	        this.bytes = source["bytes"];
	        this.createdAt = source["createdAt"];
	    }
	}
	export class PreviewBackupList {
	    backups: PreviewBackup[];
	    unrecognized: number;
	
	    static createFrom(source: any = {}) {
	        return new PreviewBackupList(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.backups = this.convertValues(source["backups"], PreviewBackup);
	        this.unrecognized = source["unrecognized"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewBackupReceipt {
	    backup: PreviewBackup;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new PreviewBackupReceipt(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.backup = this.convertValues(source["backup"], PreviewBackup);
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewCookie {
	    name: string;
	    value: string;
	    domain: string;
	    path: string;
	    expires: number;
	    httpOnly: boolean;
	    secure: boolean;
	    session: boolean;
	    sameSite?: string;
	
	    static createFrom(source: any = {}) {
	        return new PreviewCookie(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.value = source["value"];
	        this.domain = source["domain"];
	        this.path = source["path"];
	        this.expires = source["expires"];
	        this.httpOnly = source["httpOnly"];
	        this.secure = source["secure"];
	        this.session = source["session"];
	        this.sameSite = source["sameSite"];
	    }
	}
	export class PreviewMetadataSQLiteCheck {
	    status: string;
	    sourceSchema?: number;
	    targetSchema?: number;
	    counts?: profiledb.MetadataSQLiteCounts;
	
	    static createFrom(source: any = {}) {
	        return new PreviewMetadataSQLiteCheck(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = source["status"];
	        this.sourceSchema = source["sourceSchema"];
	        this.targetSchema = source["targetSchema"];
	        this.counts = this.convertValues(source["counts"], profiledb.MetadataSQLiteCounts);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProfileCatalogRow {
	    id: string;
	    tags: string[];
	    tagRevision: number;
	    lastOpenedUTC: string;
	
	    static createFrom(source: any = {}) {
	        return new ProfileCatalogRow(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.tags = source["tags"];
	        this.tagRevision = source["tagRevision"];
	        this.lastOpenedUTC = source["lastOpenedUTC"];
	    }
	}
	export class ProfileCatalogView {
	    source: string;
	    rows: ProfileCatalogRow[];
	
	    static createFrom(source: any = {}) {
	        return new ProfileCatalogView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.source = source["source"];
	        this.rows = this.convertValues(source["rows"], ProfileCatalogRow);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewProfileSnapshot {
	    profiles: ProfileView[];
	    groups: profiledb.Group[];
	    consistency: string;
	    catalog?: ProfileCatalogView;
	
	    static createFrom(source: any = {}) {
	        return new PreviewProfileSnapshot(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profiles = this.convertValues(source["profiles"], ProfileView);
	        this.groups = this.convertValues(source["groups"], profiledb.Group);
	        this.consistency = source["consistency"];
	        this.catalog = this.convertValues(source["catalog"], ProfileCatalogView);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewRollbackStage {
	    id: string;
	    backup: PreviewBackup;
	    targetRevision: number;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new PreviewRollbackStage(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.backup = this.convertValues(source["backup"], PreviewBackup);
	        this.targetRevision = source["targetRevision"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class PreviewTab {
	    id: string;
	    url: string;
	    title: string;
	
	    static createFrom(source: any = {}) {
	        return new PreviewTab(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.url = source["url"];
	        this.title = source["title"];
	    }
	}
	export class PreviewVersionReceipt {
	    state: string;
	    before: ProfileView;
	    after: ProfileView;
	    backup: PreviewBackup;
	
	    static createFrom(source: any = {}) {
	        return new PreviewVersionReceipt(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.state = source["state"];
	        this.before = this.convertValues(source["before"], ProfileView);
	        this.after = this.convertValues(source["after"], ProfileView);
	        this.backup = this.convertValues(source["backup"], PreviewBackup);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProfileCatalogMutation {
	    row: ProfileCatalogRow;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProfileCatalogMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.row = this.convertValues(source["row"], ProfileCatalogRow);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	
	export class ProfileConfigImportResult {
	    profile: ProfileView;
	    durabilityUncertain: boolean;
	    warnings?: string[];
	    unsupportedFields?: string[];
	
	    static createFrom(source: any = {}) {
	        return new ProfileConfigImportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.durabilityUncertain = source["durabilityUncertain"];
	        this.warnings = source["warnings"];
	        this.unsupportedFields = source["unsupportedFields"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProfileMutation {
	    profile: ProfileView;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProfileMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProfileProcessView {
	    profileId: string;
	    state: string;
	    pid: number;
	    exitCode: number;
	    startedAt: string;
	    endedAt?: string;
	    detail?: string;
	    cleanupUnconfirmed?: boolean;
	    historyStatus?: string;
	    extensionsLoaded?: number;
	    extensionFailures?: string;
	
	    static createFrom(source: any = {}) {
	        return new ProfileProcessView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.state = source["state"];
	        this.pid = source["pid"];
	        this.exitCode = source["exitCode"];
	        this.startedAt = source["startedAt"];
	        this.endedAt = source["endedAt"];
	        this.detail = source["detail"];
	        this.cleanupUnconfirmed = source["cleanupUnconfirmed"];
	        this.historyStatus = source["historyStatus"];
	        this.extensionsLoaded = source["extensionsLoaded"];
	        this.extensionFailures = source["extensionFailures"];
	    }
	}
	export class ProfileRecoveryView {
	    profileId: string;
	    state: string;
	
	    static createFrom(source: any = {}) {
	        return new ProfileRecoveryView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.state = source["state"];
	    }
	}
	
	export class ProxyBindingMutation {
	    profile: ProfileView;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProxyBindingMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProxyCheckResult {
	    ok: boolean;
	    statusCode?: number;
	    latencyMs: number;
	    error?: string;
	
	    static createFrom(source: any = {}) {
	        return new ProxyCheckResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ok = source["ok"];
	        this.statusCode = source["statusCode"];
	        this.latencyMs = source["latencyMs"];
	        this.error = source["error"];
	    }
	}
	export class ProxyDeletion {
	    id: string;
	    deleted: boolean;
	    conflict: boolean;
	    inUse: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProxyDeletion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.deleted = source["deleted"];
	        this.conflict = source["conflict"];
	        this.inUse = source["inUse"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class ProxyMutation {
	    proxy: proxies.View;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProxyMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.proxy = this.convertValues(source["proxy"], proxies.View);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SettingsMutation {
	    preferences: settings.Preferences;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new SettingsMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.preferences = this.convertValues(source["preferences"], settings.Preferences);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class TemplateDeletion {
	    id: string;
	    revision: number;
	    name: string;
	    deleted: boolean;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new TemplateDeletion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.revision = source["revision"];
	        this.name = source["name"];
	        this.deleted = source["deleted"];
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	}
	export class TemplateView {
	    id: string;
	    name: string;
	    remark: string;
	    family: string;
	    version: string;
	    kernelDigest: string;
	    preferences: browserconfig.Config;
	    revision: number;
	    createdAt: string;
	    updatedAt: string;
	    generationStatus: string;
	
	    static createFrom(source: any = {}) {
	        return new TemplateView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.remark = source["remark"];
	        this.family = source["family"];
	        this.version = source["version"];
	        this.kernelDigest = source["kernelDigest"];
	        this.preferences = this.convertValues(source["preferences"], browserconfig.Config);
	        this.revision = source["revision"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	        this.generationStatus = source["generationStatus"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class TemplateMutation {
	    template: TemplateView;
	    conflict: boolean;
	    durabilityUncertain: boolean;
	
	    static createFrom(source: any = {}) {
	        return new TemplateMutation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.template = this.convertValues(source["template"], TemplateView);
	        this.conflict = source["conflict"];
	        this.durabilityUncertain = source["durabilityUncertain"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class TransferImportResult {
	    job: transfer.Job;
	    profile: ProfileView;
	    warnings?: string[];
	
	    static createFrom(source: any = {}) {
	        return new TransferImportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.job = this.convertValues(source["job"], transfer.Job);
	        this.profile = this.convertValues(source["profile"], ProfileView);
	        this.warnings = source["warnings"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace profiledb {
	
	export class ExtensionSet {
	
	
	    static createFrom(source: any = {}) {
	        return new ExtensionSet(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	
	    }
	}
	export class Group {
	    id: string;
	    name: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new Group(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.revision = source["revision"];
	    }
	}
	export class GroupImportRowResult {
	    id: string;
	    status: string;
	
	    static createFrom(source: any = {}) {
	        return new GroupImportRowResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.status = source["status"];
	    }
	}
	export class KernelReferences {
	    active: number;
	    archived: number;
	
	    static createFrom(source: any = {}) {
	        return new KernelReferences(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.active = source["active"];
	        this.archived = source["archived"];
	    }
	}
	export class MetadataSQLiteCounts {
	    activeProfiles: number;
	    archivedProfiles: number;
	    groups: number;
	    retiredDirectories: number;
	    groupImportBatches: number;
	    groupImportRows: number;
	    profileImports: number;
	
	    static createFrom(source: any = {}) {
	        return new MetadataSQLiteCounts(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.activeProfiles = source["activeProfiles"];
	        this.archivedProfiles = source["archivedProfiles"];
	        this.groups = source["groups"];
	        this.retiredDirectories = source["retiredDirectories"];
	        this.groupImportBatches = source["groupImportBatches"];
	        this.groupImportRows = source["groupImportRows"];
	        this.profileImports = source["profileImports"];
	    }
	}

}

export namespace proxies {
	
	export class View {
	    id: string;
	    name: string;
	    protocol: string;
	    host: string;
	    port: number;
	    remark: string;
	    revision: number;
	    authenticated: boolean;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new View(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.protocol = source["protocol"];
	        this.host = source["host"];
	        this.port = source["port"];
	        this.remark = source["remark"];
	        this.revision = source["revision"];
	        this.authenticated = source["authenticated"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}

}

export namespace settings {
	
	export class Preferences {
	    theme: string;
	    locale: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new Preferences(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.theme = source["theme"];
	        this.locale = source["locale"];
	        this.revision = source["revision"];
	    }
	}

}

export namespace transfer {
	
	export class InspectResult {
	    fileName: string;
	    format: string;
	    version: number;
	    createdAt: string;
	    encrypted: boolean;
	    sha256: string;
	    sizeBytes: number;
	    profileName?: string;
	    family?: string;
	    kernelVersion?: string;
	    cookieCount?: number;
	
	    static createFrom(source: any = {}) {
	        return new InspectResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.fileName = source["fileName"];
	        this.format = source["format"];
	        this.version = source["version"];
	        this.createdAt = source["createdAt"];
	        this.encrypted = source["encrypted"];
	        this.sha256 = source["sha256"];
	        this.sizeBytes = source["sizeBytes"];
	        this.profileName = source["profileName"];
	        this.family = source["family"];
	        this.kernelVersion = source["kernelVersion"];
	        this.cookieCount = source["cookieCount"];
	    }
	}
	export class Job {
	    id: string;
	    direction: string;
	    profileId?: string;
	    profileName: string;
	    fileName: string;
	    encrypted: boolean;
	    sha256: string;
	    sizeBytes: number;
	    status: string;
	    error?: string;
	    createdAt: string;
	    updatedAt: string;
	    finishedAt?: string;
	
	    static createFrom(source: any = {}) {
	        return new Job(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.direction = source["direction"];
	        this.profileId = source["profileId"];
	        this.profileName = source["profileName"];
	        this.fileName = source["fileName"];
	        this.encrypted = source["encrypted"];
	        this.sha256 = source["sha256"];
	        this.sizeBytes = source["sizeBytes"];
	        this.status = source["status"];
	        this.error = source["error"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	        this.finishedAt = source["finishedAt"];
	    }
	}

}

export namespace windowsync {
	
	export class ProfileResult {
	    profileId: string;
	    ok: boolean;
	    detail?: string;
	
	    static createFrom(source: any = {}) {
	        return new ProfileResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.profileId = source["profileId"];
	        this.ok = source["ok"];
	        this.detail = source["detail"];
	    }
	}
	export class ActionReport {
	    action: string;
	    results: ProfileResult[];
	
	    static createFrom(source: any = {}) {
	        return new ActionReport(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.action = source["action"];
	        this.results = this.convertValues(source["results"], ProfileResult);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class LogEntry {
	    time: string;
	    level: string;
	    action: string;
	    detail: string;
	
	    static createFrom(source: any = {}) {
	        return new LogEntry(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.time = source["time"];
	        this.level = source["level"];
	        this.action = source["action"];
	        this.detail = source["detail"];
	    }
	}
	export class Prefs {
	    syncNavigate: boolean;
	    syncReload: boolean;
	    syncTabs: boolean;
	    syncScroll: boolean;
	    pollIntervalMs: number;
	    typingDelayMs: number;
	
	    static createFrom(source: any = {}) {
	        return new Prefs(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.syncNavigate = source["syncNavigate"];
	        this.syncReload = source["syncReload"];
	        this.syncTabs = source["syncTabs"];
	        this.syncScroll = source["syncScroll"];
	        this.pollIntervalMs = source["pollIntervalMs"];
	        this.typingDelayMs = source["typingDelayMs"];
	    }
	}
	
	export class Status {
	    running: boolean;
	    masterId: string;
	    followerIds: string[];
	    prefs: Prefs;
	    startedAt?: string;
	    lastSyncAt?: string;
	    syncCount: number;
	    errorCount: number;
	    lastError?: string;
	    logs: LogEntry[];
	
	    static createFrom(source: any = {}) {
	        return new Status(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.running = source["running"];
	        this.masterId = source["masterId"];
	        this.followerIds = source["followerIds"];
	        this.prefs = this.convertValues(source["prefs"], Prefs);
	        this.startedAt = source["startedAt"];
	        this.lastSyncAt = source["lastSyncAt"];
	        this.syncCount = source["syncCount"];
	        this.errorCount = source["errorCount"];
	        this.lastError = source["lastError"];
	        this.logs = this.convertValues(source["logs"], LogEntry);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

