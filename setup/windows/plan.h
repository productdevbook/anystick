#include <string.h>
#include <stdio.h>
#include <wchar.h>
#include <stdbool.h>
#include <stdlib.h>

#ifdef _WIN32
#define same(a,b) (_wcsicmp((a),(b)) == 0)
#define starts(a,b) (_wcsnicmp((a),(b),wcslen(b)) == 0)
#else
#define same(a,b) (wcscasecmp((a),(b)) == 0)
#define starts(a,b) (wcsncasecmp((a),(b),wcslen(b)) == 0)
#endif

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define USBID L"USB\\VID_2CA3&PID_"
#define RC2 USBID L"1021&MI_00"
#define RM330 USBID L"1023&MI_01"
#define VENDOR_CLASS L"USB\\Class_FF&SubClass_43&Prot_01"
#define WINID L"USB\\MS_COMP_WINUSB"

typedef struct {
    const wchar_t *id;
    unsigned short pid;
    unsigned char number, output, input;
} Port;

static const Port ports[] = {
    { RC2, 0x1021, 0, 0x01, 0x81 },
    { RM330, 0x1023, 1, 0x02, 0x83 }
};

static bool contains(const wchar_t *list, const wchar_t *item) {
    for (; *list; list += wcslen(list) + 1)
        if (same(list, item)) return true;
    return false;
}

static const Port *candidate(const wchar_t *instance) {
    for (size_t i = 0; i < COUNT(ports); i++) {
        const wchar_t *id = ports[i].id;
        if (!starts(instance, id)) continue;
        const wchar_t *suffix = instance + wcslen(id);
        if (*suffix == L'\\' && suffix[1] && !wcschr(suffix + 1, L'\\')) return &ports[i];
    }
    return NULL;
}

enum Detection { MISSING, STARTING, WRONG, MULTIPLE, FOUND };

static enum Detection select_device(const wchar_t *list, const wchar_t **selected) {
    int parents=0, children=0;
    bool starting=false, dji=false;
    for (const wchar_t *p=list; *p; p+=wcslen(p)+1) {
        if (starts(p,L"USB\\VID_18D1&PID_4EE7\\") ||
            starts(p,L"USB\\VID_18D1&PID_4EE7&MI_")) starting=true;
        if (!starts(p,USBID)) continue;
        dji=true;
        const wchar_t *pid=p+wcslen(USBID);
        if (wcslen(pid)>4 && pid[4]==L'\\') parents++;
        const Port *port=candidate(p);
        if (!port) continue;
        children++;
        *selected=p;
    }
    if (parents>1 || children>1 || (starting && dji)) return MULTIPLE;
    if (starting) return STARTING;
    if (!dji) return MISSING;
    return children==1 && parents==1 ? FOUND : WRONG;
}

static bool eligible(const Port *port, const wchar_t *hardware,
                     const wchar_t *compatible, const wchar_t *parent) {
    return port && contains(hardware, port->id) && contains(compatible, VENDOR_CLASS)
        && same(parent, L"usbccgp");
}

static bool layout(const Port *port, const unsigned char *p, size_t n) {
    if (n<9 || p[0]!=9 || p[1]!=2 || n!=(size_t)p[2]+256u*p[3]) return false;
    bool found=false, active=false, in=false, out=false;
    unsigned remaining=0;
    while (n) {
        if (n<2 || p[0]<2 || p[0]>n) return false;
        if (p[1]==11 && (p[0]<8 || (p[3]>1 && p[2]<=port->number &&
                                     port->number<p[2]+p[3]))) return false;
        if (p[1]==4) {
            if (p[0]<9 || remaining) return false;
            active=p[2]==port->number && !p[3];
            if (active) {
                if (found || p[5]!=255 || p[6]!=67 || p[7]!=1) return false;
                found=true;
                remaining=p[4];
            }
        } else if (active && p[1]==5) {
            if (p[0]<7 || !remaining) return false;
            remaining--;
            if ((p[3]&3)==2) {
                if (p[2]==port->input) in=true;
                if (p[2]==port->output) out=true;
            }
        }
        n-=p[0];
        p+=p[0];
    }
    return in && out && !remaining;
}

typedef struct {
    wchar_t inf[260], section[256], version[64], service[256], match[256];
} Driver;

static bool identical(const Driver *a, const Driver *b) {
    return same(a->inf,b->inf) && same(a->section,b->section)
        && same(a->version,b->version) && same(a->service,b->service)
        && same(a->match,b->match);
}

static bool winusb(const Driver *d) { return same(d->service, L"WinUSB"); }

static bool inbox_driver(const Driver *d) {
    return winusb(d) && same(d->inf,L"winusb.inf") && same(d->match,WINID);
}

static bool restorable(const Driver *d, const wchar_t *id) {
    if (!d->inf[0]) return !d->service[0] && !d->section[0] && !d->version[0] && !d->match[0];
    if (!starts(d->inf,L"oem") || !wcsspn(d->inf+3,L"0123456789")) return false;
    return same(d->inf+3+wcsspn(d->inf+3,L"0123456789"),L".inf") &&
        (same(d->service,L"libusb0_device") || same(d->service,L"libusb0_dji")) &&
        d->section[0] && d->version[0] && same(d->match,id);
}

enum Action { STOP, NOTHING, SWITCH, ADD_GUID, RESTORE, REMOVE_GUID, FINISH, KEEP_UPDATE };

static enum Action plan(const Driver *now, const Driver *saved, const wchar_t *id,
                        bool guid, bool own, bool undo) {
    if (saved && guid && !own) return STOP;
    if (undo) {
        if (!saved) return STOP;
        if (identical(now,saved)) return own ? REMOVE_GUID : FINISH;
        if (restorable(now,id) && now->inf[0]) return KEEP_UPDATE;
        if (winusb(saved)) return STOP;
        if (inbox_driver(now) || (restorable(now,id) && !now->inf[0] && saved->inf[0]))
            return RESTORE;
        return STOP;
    }
    if (winusb(now)) {
        if (guid) return NOTHING;
        if (saved && !identical(now,saved) && (winusb(saved) || !inbox_driver(now))) return STOP;
        return ADD_GUID;
    }
    if (saved || guid || !restorable(now,id)) return STOP;
    return SWITCH;
}

static int simulate(void) {
#define CHECK(expr) do { if (!(expr)) { printf("Failed line %d\n", __LINE__); return 1; } } while (0)
    const wchar_t *selected=NULL;
#define ONE_RC USBID L"1021\\a\0" RC2 L"\\b\0"
#define SECOND_RC USBID L"1023\\c\0" RM330 L"\\d\0"
#define BOOT L"USB\\VID_18D1&PID_4EE7\\e\0"
    CHECK(select_device(L"",&selected)==MISSING);
    CHECK(select_device(BOOT,&selected)==STARTING);
    CHECK(select_device(ONE_RC BOOT,&selected)==MULTIPLE);
    CHECK(select_device(ONE_RC SECOND_RC,&selected)==MULTIPLE);
    CHECK(select_device(ONE_RC ONE_RC,&selected)==MULTIPLE);
    CHECK(select_device(USBID L"0047\\a\0",&selected)==WRONG);
    CHECK(select_device(ONE_RC,&selected)==FOUND && same(selected,RC2 L"\\b"));
    CHECK(select_device(SECOND_RC,&selected)==FOUND && same(selected,RM330 L"\\d"));
    const wchar_t *skip[] = {
        USBID L"1021\\a", USBID L"1021&MI_01\\a", USBID L"1023&MI_00\\a",
        L"USB\\VID_05C6&PID_1021&MI_00\\a", USBID L"0047&MI_00\\a",
        USBID L"004B&MI_00\\a", USBID L"0064&MI_00\\a", RC2 L"0\\a", RM330 L"\\"
    };
    for (size_t i=0; i<COUNT(skip); ++i) CHECK(!candidate(skip[i]));
    CHECK(candidate(RC2 L"\\a")==&ports[0]);
    CHECK(candidate(RM330 L"\\b")==&ports[1]);
    for (size_t i=0; i<COUNT(ports); ++i) {
        const Port *port=&ports[i];
        const wchar_t *hw=i ? RM330 L"\0" : RC2 L"\0";
        CHECK(eligible(port,hw,VENDOR_CLASS L"\0",L"usbccgp"));
        CHECK(!eligible(&ports[1-i],hw,VENDOR_CLASS L"\0",L"usbccgp"));
        CHECK(!eligible(port,hw,L"USB\\Class_FF&SubClass_43\0",L"usbccgp"));
        CHECK(!eligible(port,hw,VENDOR_CLASS L"\0",L"WinUSB"));
        unsigned char config[]={9,2,32,0,1,1,0,128,50, 9,4,port->number,0,2,255,67,1,0,
                                7,5,port->output,2,0,2,0, 7,5,port->input,2,0,2,0};
        CHECK(layout(port,config,sizeof config));
        config[20]=ports[1-i].output;
        config[27]=ports[1-i].input;
        CHECK(!layout(port,config,sizeof config));
        config[20]=port->output;
        config[27]=port->input;
        CHECK(!layout(&ports[1-i],config,sizeof config));
        for (size_t j=0;j<sizeof config;j++) CHECK(!layout(port,config,j));
        const int change[]={9,11,12,13,14,15,16,18,20,21,25,27,28};
        for (size_t j=0;j<COUNT(change);j++) {
            config[change[j]]^=1;
            CHECK(!layout(port,config,sizeof config));
            config[change[j]]^=1;
        }
    }
    unsigned char composite[]={9,2,41,0,2,1,0,128,50, 9,4,0,0,0,6,1,1,0,
                               9,4,1,0,2,255,67,1,0, 7,5,2,2,0,2,0, 7,5,0x83,2,0,2,0};
    CHECK(layout(&ports[1],composite,sizeof composite));
    composite[9]=0;
    CHECK(!layout(&ports[1],composite,sizeof composite));
    composite[9]=255;
    CHECK(!layout(&ports[1],composite,sizeof composite));
    composite[9]=9;
    composite[10]=11;
    composite[12]=2;
    CHECK(!layout(&ports[1],composite,sizeof composite));
    const wchar_t *id=RC2;
    Driver none={0}, dji={L"oem41.inf", L"LIBUSB_WIN32_DEV.NTAMD64", L"5.0.0.7",
                           L"libusb0_device", RC2};
    Driver inbox={L"winusb.inf", L"WINUSB", L"10.0.0.0", L"WinUSB", WINID};
    CHECK(plan(&none,NULL,id,false,false,false)==SWITCH);
    CHECK(plan(&dji,NULL,id,false,false,false)==SWITCH);
    CHECK(plan(&dji,NULL,RM330,false,false,false)==STOP);
    CHECK(plan(&dji,&dji,id,false,false,false)==STOP);
    CHECK(plan(&inbox,NULL,id,false,false,false)==ADD_GUID);
    CHECK(plan(&inbox,NULL,id,true,false,false)==NOTHING);
    CHECK(plan(&inbox,&inbox,id,true,true,true)==REMOVE_GUID);
    CHECK(plan(&inbox,&dji,id,true,true,true)==RESTORE);
    CHECK(plan(&inbox,&none,id,false,false,true)==RESTORE);
    CHECK(plan(&none,&dji,id,false,false,true)==RESTORE);
    CHECK(plan(&dji,&none,id,true,true,true)==KEEP_UPDATE);
    CHECK(plan(&dji,&dji,id,false,false,true)==FINISH);
    CHECK(plan(&dji,NULL,id,false,false,true)==STOP);
    CHECK(plan(&dji,NULL,id,true,false,false)==STOP);
    CHECK(plan(&inbox,&dji,id,true,false,true)==STOP);
    Driver changed=dji;
    changed.version[0]=L'6';
    CHECK(plan(&changed,&dji,id,true,true,true)==KEEP_UPDATE);
    changed.service[0]=L'X';
    CHECK(plan(&changed,&dji,id,true,true,true)==STOP);
    inbox.match[0]=L'X';
    CHECK(plan(&inbox,&dji,id,true,true,true)==STOP);
    puts("Simulated USB IDs, descriptors, install, conflicts and undo passed.");
    return 0;
}
