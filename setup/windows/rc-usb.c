#define UNICODE
#define _UNICODE
#define _WIN32_WINNT 0x0A00
#define _CRT_SECURE_NO_WARNINGS
#include "plan.h"

#ifdef _WIN32
#include <windows.h>
#include <setupapi.h>
#include <newdev.h>
#include <cfgmgr32.h>
#include <initguid.h>
#include <devpkey.h>
#include <usbioctl.h>
#include <winusb.h>
#include <strsafe.h>
#include <stddef.h>
#include <conio.h>

#define STORE L"SOFTWARE\\AnyStick\\UsbUndo1"
#define OUR_GUID L"{D9751A8E-5E75-43BA-9002-8D3471398CCF}"
#define GUIDS L"DeviceInterfaceGUIDs"
#define SINGLE L"DeviceInterfaceGUID"
#define REQUIRE(ok) do { if (!(ok)) fail(#ok,GetLastError()); } while (0)
#define REG(call) do { LSTATUS e_=(call); if(e_) fail(#call,(DWORD)e_); } while (0)
#define CM(call) do { CONFIGRET c_=(call); if(c_) fail(#call,c_); } while (0)

static bool interactive, turkish;
static UINT original_cp;

static void restore_cp(void) {
    fflush(stdout);
    SetConsoleOutputCP(original_cp);
}

#define T(en,tr) (turkish ? tr : en)

static void wait_close(void) {
    if (!interactive) return;
    puts(T("Press Q to close.", "Kapatmak için Q tuşuna bas."));
    fflush(stdout);
    FlushConsoleInputBuffer(GetStdHandle(STD_INPUT_HANDLE));
    for (;;) {
        int key=_getch();
        if (key=='q' || key=='Q' || key==EOF) return;
    }
}

static void fail(const char *why, DWORD code) {
    if (!interactive) fprintf(stderr,"Stopped at %s\n",why);
    printf(T("Setup failed (code %lu).\n","Kurulum başarısız oldu (kod %lu).\n"),code);
    puts(T("Close USB apps. Unplug the remote and plug it in again.",
           "USB kullanan uygulamaları kapat. Kumandayı çıkarıp yeniden tak."));
    puts(T("Open setup again and try Undo. If it fails, see the recovery guide.",
           "Kurulumu tekrar aç ve Geri al'ı dene. Olmazsa kurtarma kılavuzuna bak."));
    exit(1);
}

typedef struct {
    WCHAR instance[MAX_DEVICE_ID_LEN], parent[MAX_DEVICE_ID_LEN];
    DEVINST node, composite;
    FILETIME arrival;
    const Port *port;
    WCHAR product[256];
    bool compatible_winusb;
    Driver driver;
} Device;

typedef struct {
    WCHAR multi[2048], single[128];
    bool present, own;
} Paths;

static void property(DEVINST node, const DEVPROPKEY *key, WCHAR *out,
                     ULONG size, DEVPROPTYPE type) {
    ULONG bytes = size;
    DEVPROPTYPE actual;
    CONFIGRET r = CM_Get_DevNode_PropertyW(node,key,&actual,(BYTE *)out,&bytes,0);
    if (r == CR_NO_SUCH_VALUE) { out[0]=0; return; }
    if (r || actual != type || bytes>size || bytes < 2 || bytes%2 || out[bytes/2-1] ||
        (type == DEVPROP_TYPE_STRING && wcslen(out)+1!=bytes/2) ||
        (type == DEVPROP_TYPE_STRING_LIST && (bytes<4 || out[bytes/2-2])))
        fail("device property",r);
}
#define READ(node,key,field) property(node,&DEVPKEY_Device_##key,field,sizeof(field),DEVPROP_TYPE_STRING)

static DWORD hub_query(HANDLE hub, DWORD code, void *data, DWORD size) {
    DWORD bytes=0;
    REQUIRE(DeviceIoControl(hub,code,data,size,data,size,&bytes,NULL));
    REQUIRE(bytes<=size);
    return bytes;
}

static bool check_layout(Device *d) {
    DEVINST hub_node;
    WCHAR hub_id[MAX_DEVICE_ID_LEN], names[4096]={0}, driver[256];
    CM(CM_Get_Parent(&hub_node,d->composite,0));
    CM(CM_Get_Device_IDW(hub_node,hub_id,COUNT(hub_id),0));
    GUID hub_guid=GUID_DEVINTERFACE_USB_HUB;
    CM(CM_Get_Device_Interface_ListW(&hub_guid,hub_id,names,COUNT(names),
                                     CM_GET_DEVICE_INTERFACE_LIST_PRESENT));
    REQUIRE(*names && wmemchr(names,0,COUNT(names)-1) && !names[wcslen(names)+1]);
    ULONG port=0, size=sizeof port;
    DEVPROPTYPE type;
    CM(CM_Get_DevNode_PropertyW(d->composite,&DEVPKEY_Device_Address,&type,
                                (BYTE *)&port,&size,0));
    REQUIRE(size==sizeof port && port>0 && port<=255 &&
            (type==DEVPROP_TYPE_UINT32 || type==DEVPROP_TYPE_INT32));
    READ(d->composite,Driver,driver);
    HANDLE hub=CreateFileW(names,GENERIC_WRITE,FILE_SHARE_READ|FILE_SHARE_WRITE,
                           NULL,OPEN_EXISTING,0,NULL);
    REQUIRE(hub!=INVALID_HANDLE_VALUE);
    USB_NODE_CONNECTION_DRIVERKEY_NAME *key=calloc(1,4096);
    REQUIRE(key);
    key->ConnectionIndex=port;
    DWORD n=hub_query(hub,IOCTL_USB_GET_NODE_CONNECTION_DRIVERKEY_NAME,key,4096);
    REQUIRE(n>=sizeof *key && key->ActualLength<=n && key->ActualLength>=sizeof *key);
    size_t bytes=key->ActualLength - offsetof(USB_NODE_CONNECTION_DRIVERKEY_NAME,DriverKeyName);
    REQUIRE(*driver && !(bytes%sizeof(WCHAR)) &&
            wmemchr(key->DriverKeyName,0,bytes/sizeof(WCHAR)) && same(key->DriverKeyName,driver));
    free(key);
    USB_NODE_CONNECTION_INFORMATION_EX *info=calloc(1,4096);
    REQUIRE(info);
    info->ConnectionIndex=port;
    n=hub_query(hub,IOCTL_USB_GET_NODE_CONNECTION_INFORMATION_EX,info,4096);
    REQUIRE(n>=sizeof *info && info->ConnectionStatus==DeviceConnected &&
            info->DeviceDescriptor.idVendor==0x2ca3 &&
            info->DeviceDescriptor.idProduct==d->port->pid);
    UCHAR config=info->CurrentConfigurationValue;
    bool single=info->DeviceDescriptor.bNumConfigurations==1;
    free(info);
    if (!single || !config) { CloseHandle(hub); return false; }
    USB_DESCRIPTOR_REQUEST *request=calloc(1,sizeof *request+65535);
    REQUIRE(request);
    USHORT length=9;
    for (int i=0;i<2;i++) {
        request->ConnectionIndex=port;
        request->SetupPacket.bmRequest=0x80;
        request->SetupPacket.bRequest=6;
        request->SetupPacket.wValue=2<<8;
        request->SetupPacket.wLength=length;
        n=hub_query(hub,IOCTL_USB_GET_DESCRIPTOR_FROM_NODE_CONNECTION,request,
                    (DWORD)sizeof *request+length);
        REQUIRE(n==sizeof *request+length);
        if (!i) {
            length=(USHORT)(request->Data[2]+256u*request->Data[3]);
            REQUIRE(length>=9);
        }
    }
    bool ok=request->Data[5]==config && layout(d->port,request->Data,length);
    free(request);
    CloseHandle(hub);
    return ok;
}

static bool inspect(Device *d) {
    WCHAR hardware[2048], compatible[2048], service[256];
    CM(CM_Locate_DevNodeW(&d->node,d->instance,CM_LOCATE_DEVNODE_NORMAL));
    CM(CM_Get_Parent(&d->composite,d->node,0));
    CM(CM_Get_Device_IDW(d->composite,d->parent,COUNT(d->parent),0));
    READ(d->composite,Service,service);
    property(d->node,&DEVPKEY_Device_HardwareIds,hardware,sizeof hardware,DEVPROP_TYPE_STRING_LIST);
    property(d->node,&DEVPKEY_Device_CompatibleIds,compatible,sizeof compatible,DEVPROP_TYPE_STRING_LIST);
    if (!eligible(d->port,hardware,compatible,service)) return false;
    d->compatible_winusb=contains(compatible,WINID);
    READ(d->composite,BusReportedDeviceDesc,d->product);
    for (WCHAR *s=d->product; *s; s++)
        if (starts(s,L"Virtual Joystick")) return false;
    ULONG size=sizeof d->arrival;
    DEVPROPTYPE type;
    CM(CM_Get_DevNode_PropertyW(d->composite,&DEVPKEY_Device_LastArrivalDate,&type,
                                (BYTE *)&d->arrival,&size,0));
    REQUIRE(size==sizeof d->arrival && type==DEVPROP_TYPE_FILETIME);
    READ(d->node,DriverInfPath,d->driver.inf);
    READ(d->node,DriverInfSection,d->driver.section);
    READ(d->node,DriverVersion,d->driver.version);
    READ(d->node,Service,d->driver.service);
    READ(d->node,MatchingDeviceId,d->driver.match);
    return check_layout(d);
}

static enum Detection find_device(Device *selected) {
    ULONG count;
    WCHAR bus[]=L"USB";
    ULONG flags=CM_GETIDLIST_FILTER_ENUMERATOR | CM_GETIDLIST_FILTER_PRESENT;
    CM(CM_Get_Device_ID_List_SizeW(&count,bus,flags));
    REQUIRE(count && count<=0x1000000);
    WCHAR *list=calloc((size_t)count+2,sizeof(WCHAR));
    REQUIRE(list);
    CM(CM_Get_Device_ID_ListW(bus,list,count,flags));
    const WCHAR *id=NULL;
    enum Detection result=select_device(list,&id);
    if (result==FOUND) {
        selected->port=candidate(id);
        REQUIRE(SUCCEEDED(StringCchCopyW(selected->instance,COUNT(selected->instance),id)));
        if (!inspect(selected)) result=WRONG;
    }
    free(list);
    return result;
}

static Device refresh(const Device *before, bool allow_driver_change) {
    Device d={0};
    REQUIRE(find_device(&d)==FOUND && same(d.instance,before->instance) &&
            same(d.parent,before->parent) && d.composite==before->composite &&
            !CompareFileTime(&d.arrival,&before->arrival) && same(d.product,before->product));
    REQUIRE(allow_driver_change || (d.node==before->node && identical(&d.driver,&before->driver)));
    return d;
}

static HKEY parameters(Device *d, REGSAM access) {
    HKEY k;
    CONFIGRET r=CM_Open_DevNode_Key(d->node,access,0,access==KEY_QUERY_VALUE ? RegDisposition_OpenExisting : RegDisposition_OpenAlways,
                                  &k,CM_REGISTRY_HARDWARE);
    if (r==CR_NO_SUCH_REGISTRY_KEY && access==KEY_QUERY_VALUE) return NULL;
    if (r) fail("open child device parameters",r);
    return k;
}

static bool value(HKEY k, LPCWSTR name, DWORD kind, WCHAR *data, DWORD size) {
    DWORD type, n=size;
    LSTATUS e=RegQueryValueExW(k,name,NULL,&type,(BYTE *)data,&n);
    if (e==ERROR_FILE_NOT_FOUND) return false;
    if (e || n>size || kind!=type || n%2 || n<4 || !*data || data[n/2-1] ||
        (kind==REG_MULTI_SZ && data[n/2-2])) fail("invalid device interface GUID value",e);
    if (kind==REG_MULTI_SZ) {
        size_t used=0;
        while (data[used]) used+=wcslen(data+used)+1;
        REQUIRE(used+1==n/2);
    } else REQUIRE(wcslen(data)+1==n/2);
    return true;
}

static Paths read_paths(HKEY k) {
    Paths p={0};
    if (k) {
        bool multi=value(k,GUIDS,REG_MULTI_SZ,p.multi,sizeof p.multi);
        bool single=value(k,SINGLE,REG_SZ,p.single,sizeof p.single);
        p.present=multi || single;
        p.own=multi && !single && same(p.multi,OUR_GUID) && !p.multi[COUNT(OUR_GUID)];
    }
    return p;
}

static Paths paths(Device *d) {
    HKEY k=parameters(d,KEY_QUERY_VALUE);
    Paths p=read_paths(k);
    if (k) RegCloseKey(k);
    return p;
}

static void set_guid(Device *d, bool add) {
    HKEY k=parameters(d,KEY_SET_VALUE|KEY_QUERY_VALUE);
    Paths p=read_paths(k);
    REQUIRE(add ? !p.present : p.own);
    static const WCHAR entry[]=OUR_GUID L"\0";
    if (add) REG(RegSetValueExW(k,GUIDS,0,REG_MULTI_SZ,(const BYTE *)entry,sizeof entry));
    else REG(RegDeleteValueW(k,GUIDS));
    RegCloseKey(k);
}

static bool load(Device *d, Driver *old) {
    DWORD n=sizeof *old;
    LSTATUS e=RegGetValueW(HKEY_LOCAL_MACHINE,STORE,d->instance,RRF_RT_REG_BINARY,
                            NULL,old,&n);
    if (e==ERROR_FILE_NOT_FOUND || e==ERROR_PATH_NOT_FOUND) return false;
    if (e || n!=sizeof *old || old->inf[COUNT(old->inf)-1] ||
        old->service[COUNT(old->service)-1] || old->version[COUNT(old->version)-1] ||
        old->section[COUNT(old->section)-1] || old->match[COUNT(old->match)-1] ||
        (!winusb(old) && !restorable(old,d->port->id)))
        fail("invalid undo record",e);
    return true;
}

static void record(Device *d, bool save, Driver *expected) {
    HKEY k;
    REG(RegCreateKeyExW(HKEY_LOCAL_MACHINE,STORE,0,NULL,0,
                        KEY_QUERY_VALUE|KEY_SET_VALUE,NULL,&k,NULL));
    Driver old={0};
    bool found=load(d,&old);
    if (save && !found) {
        REG(RegSetValueExW(k,d->instance,0,REG_BINARY,(BYTE *)&d->driver,sizeof d->driver));
    } else if (!save && found && identical(expected,&old)) {
        REG(RegDeleteValueW(k,d->instance));
    } else fail("unexpected undo record",0);
    REG(RegFlushKey(k));
    RegCloseKey(k);
}

typedef struct {
    HDEVINFO set;
    SP_DEVINFO_DATA dev;
    SP_DRVINFO_DATA_W driver;
    bool blank;
} Choice;

static Choice choose(Device *d, const Driver *restore) {
    Choice c={0};
    c.set=SetupDiCreateDeviceInfoList(NULL,NULL);
    REQUIRE(c.set!=INVALID_HANDLE_VALUE);
    c.dev.cbSize=sizeof c.dev;
    c.blank=restore && !*restore->inf;
    if (c.blank) {
        REQUIRE(SetupDiOpenDeviceInfoW(c.set,d->instance,NULL,0,&c.dev));
        return c;
    }
    WCHAR root[MAX_PATH];
    UINT len=GetSystemWindowsDirectoryW(root,COUNT(root));
    REQUIRE(len && len<COUNT(root));
    SP_DEVINSTALL_PARAMS_W params={0};
    params.cbSize=sizeof params;
    REQUIRE(SetupDiGetDeviceInstallParamsW(c.set,NULL,&params));
    params.Flags |= DI_ENUMSINGLEINF | DI_QUIETINSTALL;
    params.FlagsEx |= DI_FLAGSEX_ALLOWEXCLUDEDDRVS | DI_FLAGSEX_NO_CLASSLIST_NODE_MERGE;
    REQUIRE(SUCCEEDED(StringCchPrintfW(params.DriverPath,COUNT(params.DriverPath),
            L"%ls\\INF\\%ls",root,restore ? restore->inf : L"winusb.inf")));
    REQUIRE(SetupDiSetDeviceInstallParamsW(c.set,NULL,&params));
    REQUIRE(SetupDiBuildDriverInfoList(c.set,NULL,SPDIT_CLASSDRIVER));
    SP_DEVINFO_DATA *child=d ? &c.dev : NULL;
    if (d) REQUIRE(SetupDiOpenDeviceInfoW(c.set,d->instance,NULL,DIOD_INHERIT_CLASSDRVS,child));
    unsigned matches=0;
    for (DWORD i=0;;i++) {
        SP_DRVINFO_DATA_W driver={0};
        driver.cbSize=sizeof driver;
        if (!SetupDiEnumDriverInfoW(c.set,child,SPDIT_CLASSDRIVER,i,&driver)) {
            REQUIRE(GetLastError()==ERROR_NO_MORE_ITEMS);
            break;
        }
        SP_DRVINFO_DETAIL_DATA_W *detail=calloc(1,65536);
        REQUIRE(detail);
        detail->cbSize=sizeof *detail;
        REQUIRE(SetupDiGetDriverInfoDetailW(c.set,child,&driver,detail,65536,NULL));
        REQUIRE(wmemchr(detail->InfFileName,0,COUNT(detail->InfFileName)) &&
                wmemchr(detail->SectionName,0,COUNT(detail->SectionName)) &&
                wmemchr(detail->HardwareID,0,(65536-offsetof(SP_DRVINFO_DETAIL_DATA_W,HardwareID))/sizeof(WCHAR)));
        WCHAR version[64];
        DWORDLONG v=driver.DriverVersion;
        REQUIRE(SUCCEEDED(StringCchPrintfW(version,COUNT(version),L"%u.%u.%u.%u",
            (unsigned)(v>>48),(unsigned)((v>>32)&65535),
            (unsigned)((v>>16)&65535),(unsigned)(v&65535))));
        if (same(detail->InfFileName,params.DriverPath) &&
            same(detail->HardwareID,restore ? restore->match : WINID) &&
            (!restore || (same(detail->SectionName,restore->section) &&
                          same(version,restore->version)))) {
            c.driver=driver;
            matches++;
        }
        free(detail);
    }
    if (matches!=1) fail("Could not uniquely select the local INF model",matches);
    return c;
}

static void install(Choice *c, Device *d) {
    BOOL reboot=FALSE;
    REQUIRE(c->dev.DevInst==d->node);
    HMODULE lib=LoadLibraryExW(L"newdev.dll",NULL,LOAD_LIBRARY_SEARCH_SYSTEM32);
    REQUIRE(lib);
    FARPROC fn=GetProcAddress(lib,"DiInstallDevice");
    REQUIRE(fn);
    BOOL (WINAPI *bind_device)(HWND,HDEVINFO,PSP_DEVINFO_DATA,PSP_DRVINFO_DATA_W,DWORD,PBOOL);
    memcpy(&bind_device,&fn,sizeof bind_device);
    BOOL installed=bind_device(NULL,c->set,&c->dev,c->blank ? NULL : &c->driver,
                c->blank ? DIIDFLAG_INSTALLNULLDRIVER : DIIDFLAG_NOFINISHINSTALLUI,&reboot);
    DWORD error=installed ? ERROR_SUCCESS : GetLastError();
    if (reboot || error==ERROR_SUCCESS_REBOOT_REQUIRED || error==ERROR_SUCCESS_RESTART_REQUIRED) {
        puts(T("Restart Windows, then open setup again to finish.",
               "Windows'u yeniden başlat. Bitirmek için kurulumu tekrar aç."));
        exit(2);
    }
    if (!installed) fail("DiInstallDevice",error);
    *d=refresh(d,true);
}

static bool test_path(Device *d, const WCHAR *str) {
    GUID g;
    WCHAR names[4096]={0};
    if (wcslen(str)!=38 || str[0]!=L'{' || str[37]!=L'}' ||
        FAILED(CLSIDFromString((LPOLESTR)str,&g)) ||
        CM_Get_Device_Interface_ListW(&g,d->instance,names,COUNT(names),
                                      CM_GET_DEVICE_INTERFACE_LIST_PRESENT)!=CR_SUCCESS ||
        !*names) return false;
    HANDLE h=CreateFileW(names,GENERIC_READ|GENERIC_WRITE,FILE_SHARE_READ|FILE_SHARE_WRITE,
                          NULL,OPEN_EXISTING,FILE_FLAG_OVERLAPPED,NULL);
    if (h==INVALID_HANDLE_VALUE) return false;
    WINUSB_INTERFACE_HANDLE usb;
    bool in=false,out=false;
    if (WinUsb_Initialize(h,&usb)) {
        USB_INTERFACE_DESCRIPTOR desc;
        if (WinUsb_QueryInterfaceSettings(usb,0,&desc) && desc.bInterfaceNumber==d->port->number &&
            desc.bInterfaceClass==255 && desc.bInterfaceSubClass==67 && desc.bInterfaceProtocol==1) {
            for (UCHAR i=0; i<desc.bNumEndpoints; i++) {
                WINUSB_PIPE_INFORMATION pipe;
                if (WinUsb_QueryPipe(usb,0,i,&pipe) && pipe.PipeType==UsbdPipeTypeBulk) {
                    if (pipe.PipeId==d->port->input) in=true;
                    if (pipe.PipeId==d->port->output) out=true;
                }
            }
        }
        WinUsb_Free(usb);
    }
    CloseHandle(h);
    return in && out;
}

static bool verified(Device *d, const Paths *p) {
    if (!winusb(&d->driver)) return false;
    for (const WCHAR *g=p->multi; *g; g+=wcslen(g)+1)
        if (test_path(d,g)) return true;
    return test_path(d,p->single);
}

static void describe(const char *label, Driver *d) {
    printf("%s: %ls %ls %ls %ls\n",label,*d->inf ? d->inf : L"(unbound)",
           d->section,d->service,d->version);
}

static void require_admin(void) {
    HANDLE token;
    TOKEN_ELEVATION elevation;
    DWORD size;
    REQUIRE(OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token));
    REQUIRE(GetTokenInformation(token,TokenElevation,&elevation,sizeof elevation,&size));
    CloseHandle(token);
    if (!elevation.TokenIsElevated) fail("Run in an administrator terminal",0);
}

static void reconnect(void) {
    puts(T("Close USB apps. Unplug the remote, plug it in again and retry.",
           "USB kullanan uygulamaları kapat. Kumandayı çıkarıp tak ve tekrar dene."));
}

static void ready(void) {
    puts(T("USB is already working. Try the browser.", "USB zaten çalışıyor. Tarayıcıda dene."));
}

static void preview(enum Action apply, enum Action undo, bool works, bool unbound) {
    if (works) ready();
    else if (apply==NOTHING) reconnect();
    else if (apply==SWITCH)
        puts(T("Connect will use Windows' USB driver for the sticks.",
               "Bağlan'ı seçersen kollar için Windows'un USB sürücüsü kullanılacak."));
    else if (apply==ADD_GUID)
        puts(T("Connect will make the sticks visible to the browser.",
               "Bağlan'ı seçersen tarayıcı kumanda kollarını görebilecek."));
    else if (undo==STOP)
        puts(T("Setup cannot safely change this driver. Ask for help.",
               "Bu sürücü güvenle değiştirilemiyor. Yardım iste."));
    else puts(T("Use Undo to finish the previous setup.", "Önceki işlemi tamamlamak için Geri al'ı seç."));
    if (apply==SWITCH)
        puts(T("DJI Assistant may stop seeing the remote.",
               "DJI Assistant kumandayı artık görmeyebilir."));
    else puts(T("Only Windows settings can change.", "Yalnızca Windows ayarları değişebilir."));
    if (undo==KEEP_UPDATE)
        puts(T("Undo keeps the current DJI driver and clears our settings.",
               "Geri al'ı seçersen mevcut DJI sürücüsü kalır, ayarlarımız silinir."));
    else if (undo==RESTORE && unbound)
        puts(T("Undo clears the stick driver and its settings.",
               "Geri al, kol sürücüsünü ve ayarlarını siler."));
    else if (undo!=STOP)
        puts(T("Undo restores the previous USB settings.", "Geri al, eski USB ayarlarını geri yükler."));
    else if (apply==SWITCH || apply==ADD_GUID)
        puts(T("You can undo this change later.", "Bu işlemi daha sonra geri alabilirsin."));
    else puts(T("Undo is unavailable.", "Şu anda işlemi geri alamazsın."));
}

static int run(bool check, bool undo) {
    Device d={0};
    enum Detection result=find_device(&d);
    if (result!=FOUND) {
        switch (result) {
        case STARTING:
            puts(T("The remote may still be starting. Wait a minute and reopen setup.",
                   "Kumanda hâlâ açılıyor olabilir. Bir dakika bekle ve kurulumu tekrar aç."));
            break;
        case WRONG:
            puts(T("This device doesn't match a supported RC 2 or RC (RM330).",
                   "Bu cihaz desteklenen RC 2 veya RC (RM330) ile eşleşmiyor."));
            break;
        case MULTIPLE:
            puts(T("More than one device found. Leave only your remote connected.",
                   "Birden fazla cihaz bulundu. Yalnızca kumandanı bağlı bırak."));
            break;
        default:
            puts(T("No remote found. Turn it on and use a USB data cable.",
                   "Kumanda bulunamadı. Kumandanı aç ve USB veri kablosu kullan."));
        }
        puts(T("Nothing changed.", "Hiçbir ayar değişmedi."));
        return check ? 0 : 1;
    }
    Paths p=paths(&d);
    Driver old={0};
    bool saved=load(&d,&old);
    enum Action apply=plan(&d.driver,saved ? &old : NULL,d.port->id,p.present,p.own,false);
    enum Action back=plan(&d.driver,saved ? &old : NULL,d.port->id,p.present,p.own,true);
    bool works=apply==NOTHING && verified(&d,&p);
    printf(T("Found %s. Check that it's your screen remote.\n",
             "%s bulundu. Ekranlı kumandan olduğundan emin ol.\n"),
             d.port->number ? "DJI RC (RM330)" : "DJI RC 2");
    if (!interactive) {
        printf("USB child: %ls\nMS_COMP_WINUSB: %s\n",d.instance,d.compatible_winusb ? "yes":"no");
        describe("Now",&d.driver);
        if (saved) describe("Undo record",&old);
        printf("Device path GUID: %s\n",p.present ? "present":"missing");
    }
    preview(apply,back,works,!old.inf[0]);
    if (check) return apply==STOP ? 1 : (apply==NOTHING && !works ? 2 : 0);
    if (interactive) {
        FlushConsoleInputBuffer(GetStdHandle(STD_INPUT_HANDLE));
        puts(T("[C] Connect    [U] Undo    [Q] Close", "[C] Bağlan    [U] Geri al    [Q] Kapat"));
        fflush(stdout);
        for (;;) {
            int key=_getch();
            if (key=='q' || key=='Q' || key==EOF) { interactive=false; return 0; }
            if (key=='c' || key=='C') break;
            if (key=='u' || key=='U') { undo=true; break; }
            if (!key || key==224) (void)_getch();
        }
    }
    enum Action action=undo ? back : apply;
    if (action==NOTHING) {
        if (works) ready(); else reconnect();
        return works ? 0 : 2;
    }
    if (action==STOP) {
        if (undo && !saved) {
            puts(T("There is no saved change for this remote.",
                   "Bu kumanda için kayıtlı bir değişiklik yok."));
            return 1;
        }
        puts(T("No safe change is available. See the recovery guide.",
               "Güvenli bir değişiklik yapılamıyor. Kurtarma kılavuzuna bak."));
        return 1;
    }
    require_admin();
    if (!interactive) {
        puts(T("Type YES and press Enter to continue.", "Devam etmek için YES yazıp Enter'a bas."));
        char answer[16];
        if (!fgets(answer,sizeof answer,stdin) || strcmp(answer,"YES\n")!=0) {
            puts(T("Cancelled.", "İptal edildi."));
            return 1;
        }
    }
    SetLastError(ERROR_SUCCESS);
    HANDLE lock=CreateMutexW(NULL,TRUE,L"Global\\AnyStickUsbSetup");
    REQUIRE(lock && GetLastError()!=ERROR_ALREADY_EXISTS);
    Choice choice={0};
    if (action==SWITCH) {
        if (*d.driver.inf) {
            Choice original=choose(&d,&d.driver);
            SetupDiDestroyDeviceInfoList(original.set);
        }
        choice=choose(&d,NULL);
    }
    if (action==RESTORE) choice=choose(&d,&old);
    d=refresh(&d,false);
    Paths current=paths(&d);
    REQUIRE(current.present==p.present && current.own==p.own);
    Driver previous={0};
    REQUIRE(load(&d,&previous)==saved && (!saved || identical(&previous,&old)));
    if (!saved) {
        record(&d,true,NULL);
        REQUIRE(load(&d,&previous) && identical(&previous,&d.driver));
        d=refresh(&d,false);
        REQUIRE(!paths(&d).present);
    }
    if (undo) {
        if (action==RESTORE) install(&choice,&d);
        if (action!=KEEP_UPDATE) REQUIRE(identical(&d.driver,&old));
        current=paths(&d);
        if (current.present) {
            REQUIRE(p.own && current.own);
            set_guid(&d,false);
        }
        d=refresh(&d,false);
        REQUIRE(!paths(&d).present);
        record(&d,false,&old);
        puts(T("Undo finished. Unplug the remote and plug it in again.",
               "İşlemi geri aldın. Kumandayı çıkarıp tekrar tak."));
        return 0;
    }
    if (action==SWITCH) {
        install(&choice,&d);
        REQUIRE(inbox_driver(&d.driver));
    }
    REQUIRE(!paths(&d).present);
    set_guid(&d,true);
    d=refresh(&d,false);
    current=paths(&d);
    REQUIRE(current.own);
    if (verified(&d,&current)) {
        puts(T("USB is ready. Try the browser.", "USB hazır. Tarayıcıda dene."));
        return 0;
    }
    reconnect();
    return 2;
}
#endif

int main(int argc, char **argv) {
    if (argc==2 && !strcmp(argv[1],"simulate")) return simulate();
#ifdef _WIN32
    interactive=argc==1;
    turkish=PRIMARYLANGID(GetUserDefaultUILanguage())==LANG_TURKISH;
    if (turkish) {
        original_cp=GetConsoleOutputCP();
        if (original_cp && SetConsoleOutputCP(CP_UTF8)) atexit(restore_cp);
    }
    if (interactive) {
        SetConsoleTitleW(L"AnyStick USB");
        atexit(wait_close);
    }
    USHORT process, native;
    REQUIRE(IsWow64Process2(GetCurrentProcess(),&process,&native));
    if (native!=IMAGE_FILE_MACHINE_AMD64 || process!=IMAGE_FILE_MACHINE_UNKNOWN || sizeof(void*)!=8) {
        puts(T("This helper needs an x64 Windows PC. Nothing changed.",
               "Bu araç için x64 Windows gerekiyor. Hiçbir ayar değişmedi."));
        return 1;
    }
    if (argc==2 && !strcmp(argv[1],"probe")) {
        Choice inbox=choose(NULL,NULL);
        SetupDiDestroyDeviceInfoList(inbox.set);
        puts("Found one local inbox WinUSB model.");
        return 0;
    }
    if (interactive) return run(false,false);
    if (argc==2 && !strcmp(argv[1],"check")) return run(true,false);
    if (argc==2 && !strcmp(argv[1],"apply")) return run(false,false);
    if (argc==2 && !strcmp(argv[1],"undo")) return run(false,true);
#endif
    puts("Usage: anystick-usb-setup.exe [check|apply|undo|probe|simulate]");
    return 1;
}
