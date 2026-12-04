package gregtech.api;

/**
 * A fake GT 2.7+ {@code GregTechAPI}, for GtReflect's {@code METATILEENTITIES} lookup: the test fills slots of
 * this array, and GtReflect reads it by class and field name. (GT itself is not on the test classpath.)
 */
public class GregTechAPI {

    public static final Object[] METATILEENTITIES = new Object[64];

    private GregTechAPI() {}
}
